import { DE_AUTONOMY_MODE_LABELS } from "@/lib/autonomy-mode-labels";
import type { OptionalWidgetMessageCatalog } from "./i18n-messages.optional.en";
export const OPTIONAL_WIDGET_DE_MESSAGES = {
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
  ...DE_AUTONOMY_MODE_LABELS,
  "rail.openCount.chat": "{count} von {limit} Chats offen",
  "rail.openCount.coding": "{count} von {limit} Coding Workbenches offen",
  "rail.openCount.full": "Limit erreicht",
  "workspace.typeLimit.chat.titleOne": "1 Chat ist geöffnet",
  "workspace.typeLimit.chat.title": "{count} Chats sind geöffnet",
  "workspace.typeLimit.chat.body":
    "Keiko hält bis zu {limit} Chats gleichzeitig offen. Schließe einen, dann öffnet sich dein neuer Chat an seiner Stelle. Ein geschlossener Chat bleibt im Chatverlauf.",
  "workspace.typeLimit.coding.titleOne": "1 Coding Workbench ist geöffnet",
  "workspace.typeLimit.coding.title": "{count} Coding Workbenches sind geöffnet",
  "workspace.typeLimit.coding.body":
    "Keiko führt bis zu {limit} Coding Workbenches gleichzeitig aus. Schließe eine Workbench, deren Aufgabe erledigt ist, und öffne dann die neue.",
  "workspace.typeLimit.chat.overBody":
    "Keiko hält jetzt bis zu {limit} Chats gleichzeitig offen. Schließe {close} davon, dann öffne deinen neuen Chat. Ein geschlossener Chat bleibt im Chatverlauf.",
  "workspace.typeLimit.coding.overBody":
    "Keiko führt jetzt bis zu {limit} Coding Workbenches gleichzeitig aus. Schließe {close} Workbenches, deren Aufgabe erledigt ist, und öffne dann die neue.",
  "workspace.typeLimit.list": "Geöffnete Fenster dieser Art",
  "workspace.typeLimit.untitled": "{type} {index}",
  "workspace.typeLimit.show": "Anzeigen",
  "workspace.typeLimit.showNamed": "{title} anzeigen",
  "workspace.typeLimit.replace": "Schließen und neu öffnen",
  "workspace.typeLimit.replaceNamed": "{title} schließen und den neuen Chat öffnen",
  "workspace.typeLimit.dismiss": "Jetzt nicht",
  "atlassianConnectors.action.unlock-user-anonymization":
    "Entsperren der Jira-Anonymisierung anfordern",
  "chat.jira.accountWrite.executingNode": "Beobachteter Eigentümerknoten des Auftrags",
  "chat.jira.accountWrite.unlockScope":
    "Entsperren wurde angefordert. Die Bestätigung des Herunterfahrens ist eine menschliche Auskunft, kein nativer Nachweis eines gestoppten Prozesses. Entsperren und anschließende Anonymisierungsfolgen bleiben unbestätigt; nicht automatisch wiederholen.",
  "chat.jira.accountWrite.taskReviewAvailable":
    "Gebundener nativer Prüfstand des Anonymisierungsauftrags verfügbar",
  "chat.jira.accountWrite.taskReviewUnavailable":
    "Vollständiger gebundener Prüfstand des Anonymisierungsauftrags nicht verfügbar",
  "chat.jira.accountWrite.taskOwnerNotShutdown":
    "Ein beobachteter Auftragseigentümer oder unterbrochener Status beweist weder einen heruntergefahrenen Knoten noch einen gestoppten Worker.",
  "atlassianConnectors.action.upload-temporary-avatar": "Temporären Jira-Avatar hochladen",
  "atlassianConnectors.action.crop-temporary-avatar": "Temporären Jira-Avatar zuschneiden",
  "atlassianConnectors.action.upload-issue-type-avatar": "Jira-Vorgangstyp-Avatar hochladen",
  "atlassianConnectors.action.create-issue-type-avatar": "Jira-Vorgangstyp-Avatar erstellen",
  "atlassianConnectors.action.upload-project-avatar": "Jira-Projektavatar hochladen",
  "atlassianConnectors.action.create-project-avatar": "Jira-Projektavatar erstellen",
  "atlassianConnectors.action.set-project-avatar": "Jira-Projektavatar auswählen",
  "atlassianConnectors.action.delete-project-avatar": "Jira-Projektavatar löschen",
  "atlassianConnectors.action.upload-owned-avatar": "Zugeordneten Jira-Avatar hochladen",
  "atlassianConnectors.action.create-owned-avatar": "Zugeordneten Jira-Avatar erstellen",
  "atlassianConnectors.action.delete-owned-avatar": "Zugeordneten Jira-Avatar löschen",
  "atlassianConnectors.action.upload-user-avatar": "Jira-Benutzeravatar hochladen",
  "atlassianConnectors.action.create-user-avatar": "Jira-Benutzeravatar erstellen",
  "atlassianConnectors.action.set-user-avatar": "Jira-Benutzeravatar auswählen",
  "atlassianConnectors.action.delete-user-avatar": "Jira-Benutzeravatar löschen",
  "atlassianConnectors.action.create-user": "Jira-Benutzer erstellen",
  "atlassianConnectors.action.update-user": "Jira-Benutzer aktualisieren",
  "atlassianConnectors.action.delete-user": "Jira-Benutzer löschen",
  "atlassianConnectors.action.invalidate-user-session":
    "Jira-Benutzersitzungen zur Aufhebung anfordern",
  "atlassianConnectors.action.schedule-user-anonymization": "Jira-Benutzeranonymisierung einplanen",
  "atlassianConnectors.action.rerun-user-anonymization": "Jira-Anonymisierung erneut anfordern",
  "atlassianConnectors.action.archive-issues": "Ausgewählte Jira-Vorgänge archivieren",
  "atlassianConnectors.action.delete-issue": "Jira-Vorgang löschen",
  "atlassianConnectors.action.archive-issue": "Jira-Vorgang archivieren",
  "atlassianConnectors.action.restore-issue": "Jira-Vorgang wiederherstellen",
  "atlassianConnectors.action.move-subtask": "Jira-Unteraufgaben umsortieren",
  "atlassianConnectors.action.create-issues": "Jira-Vorgänge gemeinsam erstellen",
  "atlassianConnectors.action.create-reciprocal-remote-link":
    "Gegenseitige entfernte Jira-Verknüpfung anfordern",
  "atlassianConnectors.action.delete-project": "Jira-Projekt löschen",
  "atlassianConnectors.action.archive-project": "Jira-Projekt archivieren",
  "atlassianConnectors.action.restore-project": "Jira-Projekt wiederherstellen",
  "atlassianConnectors.action.update-project-type": "Jira-Projekttyp ändern",
  "atlassianConnectors.action.set-project-permission-scheme":
    "Jira-Projektberechtigungsschema zuweisen",
  "atlassianConnectors.action.set-project-priority-scheme": "Jira-Projektprioritätsschema zuweisen",
  "atlassianConnectors.action.remove-project-priority-scheme":
    "Jira-Projektprioritätsschema entfernen",
  "atlassianConnectors.action.update-myself": "Verbundenes Jira-Profil aktualisieren",
  "atlassianConnectors.action.update-my-password": "Passwort des verbundenen Jira-Benutzers ändern",
  "atlassianConnectors.action.update-user-password": "Jira-Benutzerpasswort ändern",
  "atlassianConnectors.action.login": "Private Jira-Sitzung herstellen",
  "atlassianConnectors.action.logout": "Private Jira-Sitzung beenden",
  "atlassianConnectors.action.release-websudo": "Erhöhte Jira-Sitzung freigeben",
  "atlassianConnectors.action.jira.validate-create-user-password":
    "Passwortrichtlinie für neuen Benutzer prüfen",
  "atlassianConnectors.action.jira.validate-update-user-password":
    "Passwortrichtlinie für Änderung prüfen",
  "atlassianConnectors.action.jira.validate-license": "Jira-Lizenz privat prüfen",
  "chat.jira.resourceWrite.requestedPresence": "Angeforderter Ressourcenbestand",
  "chat.jira.resourceWrite.requestedArchive": "Angeforderter Archivzustand",
  "chat.jira.resourceWrite.requestedAssociation": "Angeforderte Schemazuweisung",
  "chat.jira.resourceWrite.previousScheme": "Zuvor beobachtete Schema-ID",
  "chat.jira.resourceWrite.nativeIssueId": "Native Vorgangs-ID",
  "chat.jira.resourceWrite.reviewedSubtask": "Geprüfte Unteraufgabenreihenfolge",
  "chat.jira.resourceWrite.failedElement": "Native Nummer des fehlgeschlagenen Elements",
  "chat.jira.resourceWrite.failureStatus": "Nativer HTTP-Fehlerstatus",
  "chat.jira.resourceWrite.applicationLink": "ID der konfigurierten Anwendungsverknüpfung",
  "chat.jira.resourceWrite.destinationDigest": "Digest des konfigurierten Ziels",
  "chat.jira.resourceWrite.selectedRemoteIssue":
    "Ausgewählte entfernte Vorgangs-ID (nicht unabhängig beobachtet)",
  "chat.jira.resourceWrite.requestedCount": "Angeforderte Vorgangsanzahl",
  "chat.jira.resourceWrite.originalPosition": "Beobachtete ursprüngliche Position",
  "chat.jira.resourceWrite.currentPosition": "Beobachtete aktuelle Position",
  "chat.jira.resourceWrite.createdUnknown":
    "Neue Vorgangsidentitäten wurden nicht zurückgegeben. IDs oder Zuordnungen zu Eingabezeilen werden nicht abgeleitet.",
  "chat.jira.resourceWrite.bulkScope":
    "Ein nativer Sammelaufruf wurde angefordert. Zurückgegebene Vorgangs-IDs und native Teilfehler bleiben ohne Erfolgszuordnung zu Eingabezeilen erhalten. Vollständige Erstellung und Folgeeffekte bleiben unbestätigt; den Sammelaufruf nicht wiederholen.",
  "chat.jira.resourceWrite.delegationScope":
    "Jira wurde über die frisch gebundene konfigurierte Anwendungsverknüpfung zu einer delegierten gegenseitigen Verknüpfung aufgefordert. Entfernter Akteur und Vorgang sind nicht unabhängig beobachtet; lokale und entfernte Folgen können teilweise eingetreten sein.",
  "chat.jira.resourceWrite.subtaskScope":
    "Diese Aktion sortiert bestehende Unteraufgaben und ändert nicht deren Elternvorgang. Native Positionen und die geprüfte Menge beweisen nicht sämtliche Reihenfolgeeffekte.",
  "chat.jira.resourceWrite.projectScope":
    "Folgen für Projekt, Vorgänge, Berechtigungen und Schemata bleiben unbestätigt. Eine fehlende Ressource oder sichtbare Teilmenge beweist keine vollständige Löschung oder Migration. Wiederherstellung startet keinen Reindex automatisch.",
  "chat.jira.resourceWrite.issueScope":
    "Archivierungs-, Wiederherstellungs- und Löschfolgen bleiben unbestätigt. Fehlende Vorgänge und sichtbare Suchergebnisse beweisen weder vollständige Folgen noch Abwesenheit.",
  "chat.jira.accountWrite.avatarType": "Avatar-Eigentümertyp",
  "chat.jira.accountWrite.avatarId": "Beobachtete Avatar-ID",
  "chat.jira.accountWrite.uploadDigest": "Geprüfter Upload-Digest",
  "chat.jira.accountWrite.uploadBytes": "Geprüfte Upload-Bytes",
  "chat.jira.accountWrite.newOwner": "Beobachteter Schlüssel des neuen Eigentümers",
  "chat.jira.accountWrite.requestedActive": "Angeforderter Aktivzustand des Kontos",
  "chat.jira.accountWrite.observedSelection": "Unabhängig beobachtete Avatarauswahl",
  "chat.jira.accountWrite.requestedSelection": "Angeforderte Avatarauswahl",
  "chat.jira.accountWrite.temporaryRequested": "Temporärer Avatarersatz angefordert",
  "chat.jira.accountWrite.ackNeedsCrop": "Native Bestätigung: Zuschnitt erforderlich",
  "chat.jira.accountWrite.cropX": "Bestätigter X-Versatz des Zuschnitts",
  "chat.jira.accountWrite.cropY": "Bestätigter Y-Versatz des Zuschnitts",
  "chat.jira.accountWrite.cropWidth": "Bestätigte Zuschnittbreite",
  "chat.jira.accountWrite.avatarSelectionScope":
    "Bestätigung betrifft nur die unabhängig beobachtete Avatarauswahl dieses gebundenen Eigentümers, nicht Bildbytes oder jede sichtbare Verwendung.",
  "chat.jira.accountWrite.temporaryScope":
    "Temporäre Upload-/Zuschnittmetadaten sind eine Empfangsbestätigung, kein Nachweis eines gespeicherten Avatars, Bildinhalts oder einer Auswahl. Bilder und Sitzungsdaten werden nicht angezeigt.",
  "chat.jira.accountWrite.avatarConsequences":
    "Avatarerstellung oder -löschung bleibt hinsichtlich aller Bild- und Zuordnungsfolgen unbestätigt. Eine zurückgegebene ID bleibt ohne abgeleitete Auswahl oder Bildinhalte erhalten.",
  "chat.jira.accountWrite.identityConsequences":
    "Nur eine exakte Änderung ausschließlich des Anzeigenamens kann Metadaten bestätigen. Kontozugriff, Verzeichnisvorgaben, erzeugte Zugangsdaten und Löschfolgen bleiben unbestätigt.",
  "chat.jira.accountWrite.anonymizationScope":
    "Anonymisierung wurde angefordert, nicht als abgeschlossen bewiesen. Der neue Eigentümer wurde separat beobachtet; globale Verweise oder ein abgeschlossener Worker werden nicht abgeleitet.",
  "chat.jira.accountWrite.sessionInvalidationScope":
    "Sitzungsaufhebung wurde angefordert; dieses Ergebnis beweist nicht, dass alle Sitzungen beendet sind.",
  "chat.jira.accountWrite.createdIdentityUnknown":
    "Die Empfangsbestätigung enthielt keine neue Identität. Namensbasierte Wiederherstellung oder erneute Erstellung werden nicht angeboten.",
  "chat.jira.accountWrite.privateValuesOmitted":
    "Passwörter, Lizenzwerte und Sitzungscookies sind aus diesem Ergebnis und seiner gespeicherten Karte ausgeschlossen.",
  "chat.jira.accountWrite.profileScope":
    "Bestätigung betrifft den unabhängig beobachteten Anzeigenamen bei unveränderter Kontoidentität und unverändertem Aktivzustand.",
  "chat.jira.accountWrite.privateEffectScope":
    "Passwortänderungen, Abmeldung und Freigabe erhöhter Rechte bleiben nach Empfangsbestätigung unbestätigt. Eine Garantie über Zugangsdaten oder beendete Sitzungen wird nicht abgeleitet.",
  "chat.jira.accountWrite.sessionObserved":
    "Der private Sitzungsakteur wurde unabhängig mit dieser Sitzung beobachtet. Cookies oder wiederverwendbare Zugangsdaten werden nicht angezeigt.",
  "chat.jira.accountWrite.sessionUnconfirmed":
    "Eine unabhängig gebundene private Sitzung ist für dieses Ergebnis nicht bestätigt.",
  "chat.jira.accountWrite.passwordValidationScope":
    "Nur Beobachtung der nativen Passwortrichtlinie: Benutzer und Passwort wurden nicht geändert; Gültigkeit des alten Passworts oder Kontoverfügbarkeit wurden nicht festgestellt.",
  "chat.jira.accountWrite.licenseValidationScope":
    "Nur Beobachtung der nativen Lizenzprüfung: Keine Lizenz wurde aktiviert und kein Lizenzwert wird angezeigt.",
  "chat.jira.accountWrite.validationAccepted": "Native Validierung akzeptiert",
  "chat.jira.accountWrite.violationCount": "Anzahl nativer Validierungsverstöße",
  "chat.jira.humanInput.ownerShutdownConfirmation":
    "Ich habe den Jira-Knoten {node} heruntergefahren und überprüft, dass sein Anonymisierungsprozess beendet ist.",
  "chat.jira.humanInput.attestationPrivate":
    "Deine Bestätigung gilt nur für diesen geprüften Auftrag und Knoten. Keiko erfasst sie als menschliche Auskunft; Jira führt die native Entsperrung aus.",
  "chat.jira.humanInput.ownerUnavailable":
    "Der geprüfte ausführende Knoten ist nicht verfügbar. Aktualisiere den Auftrag in Jira vor einer neuen Entsperranfrage.",
  "chat.jira.humanInput.title": "Geschützte Jira-Eingabe",
  "chat.jira.humanInput.review.server": "Verbundener Jira-Server",
  "chat.jira.humanInput.review.purpose": "Zweck dieser Eingabe",
  "chat.jira.humanInput.review.actorUsername": "Verbundener Benutzername",
  "chat.jira.humanInput.review.actorKey": "Verbundener Benutzerschlüssel",
  "chat.jira.humanInput.review.target": "Ziel",
  "chat.jira.humanInput.review.targetUsername": "Geprüfter Zielbenutzername",
  "chat.jira.humanInput.review.targetKey": "Geprüfter Zielbenutzerschlüssel",
  "chat.jira.humanInput.review.proposedUsername":
    "Vorgeschlagener Benutzername (kein beobachtetes Konto)",
  "chat.jira.humanInput.review.executingNode": "Beobachteter ausführender Knoten",
  "chat.jira.humanInput.review.instance": "Verbundene Jira-Instanz",
  "chat.jira.humanInput.review.profile":
    "Die Profiländerung des verbundenen Benutzers mit dessen aktuellem Passwort bestätigen.",
  "chat.jira.humanInput.review.ownPassword": "Das Passwort des verbundenen Benutzers ändern.",
  "chat.jira.humanInput.review.userPassword":
    "Ein neues Passwort für den unten angezeigten geprüften Zielbenutzer setzen.",
  "chat.jira.humanInput.review.createValidation":
    "Ein vorgeschlagenes Passwort gegen Jiras Erstellungsrichtlinie prüfen; es wird kein Konto angelegt.",
  "chat.jira.humanInput.review.updateValidation":
    "Jiras Passwortänderungsrichtlinie für das geprüfte Ziel prüfen; kein Passwort wird geändert.",
  "chat.jira.humanInput.review.licenseValidation":
    "Eine Lizenz beim verbundenen Jira-Server prüfen; keine Lizenz wird aktiviert.",
  "chat.jira.humanInput.review.login":
    "Eine private Jira-Sitzung für den verbundenen Benutzer erstellen.",
  "chat.jira.humanInput.review.unlock":
    "Die menschliche Auskunft zum Herunterfahren für den beobachteten Anonymisierungsauftrag und Knoten geben.",
  "chat.jira.humanInput.review.unavailable":
    "Verbundener Server und Ziel konnten nicht geprüft werden. Aktualisiere vor der Eingabe geschützter Werte.",
  "chat.jira.humanInput.password": "Passwort",
  "chat.jira.humanInput.currentPassword": "Aktuelles Passwort",
  "chat.jira.humanInput.newPassword": "Neues Passwort",
  "chat.jira.humanInput.oldPassword": "Bisheriges Passwort",
  "chat.jira.humanInput.license": "Lizenzschlüssel",
  "chat.jira.humanInput.waiting": "Diese Jira-Aktion benötigt deine Eingabe.",
  "chat.jira.humanInput.ready": "Deine Eingabe ist verschlüsselt für diese Aktion hinterlegt.",
  "chat.jira.humanInput.consumed":
    "Deine Eingabe wurde einmal verwendet. Das Aktionsergebnis steht in der Ergebniskarte.",
  "chat.jira.humanInput.cancelled": "Du hast diese Eingabe abgebrochen.",
  "chat.jira.humanInput.expired":
    "Das Eingabefenster ist abgelaufen. Aktualisiere das Aktionsergebnis, bevor du über das weitere Vorgehen entscheidest.",
  "chat.jira.humanInput.private":
    "Nur Jira erhält diese Werte. Sie erscheinen weder beim Modell noch im Chat oder in gespeicherten Entwürfen. Die bestehenden Aktionsberechtigungen gelten weiterhin.",
  "chat.jira.humanInput.failed":
    "Der Eingabestatus konnte nicht bestätigt werden. Aktualisiere vor einer erneuten Eingabe; die Übermittlung wird nicht automatisch wiederholt.",
  "chat.jira.humanInput.fields": "Benötigte geschützte Felder",
  "chat.jira.humanInput.optional": "Optional",
  "chat.jira.humanInput.required": "Erforderlich",
  "chat.jira.humanInput.submit": "Geschützt übermitteln",
  "chat.jira.humanInput.cancel": "Eingabe abbrechen",
  "chat.jira.humanInput.refresh": "Eingabestatus aktualisieren",
  "chat.jira.jobs.noPriorTask":
    "Jira meldet keinen früheren Reindex-Auftrag für die Abfrage des aktuellen oder letzten Auftrags. Auftrags-ID, Fortschritt oder Abschluss werden nicht abgeleitet.",
  "atlassianConnectors.action.create-group": "Jira-Gruppe erstellen",
  "atlassianConnectors.action.delete-group": "Jira-Gruppe löschen",
  "atlassianConnectors.action.add-group-user": "Jira-Gruppenmitglied hinzufügen",
  "atlassianConnectors.action.remove-group-user": "Jira-Gruppenmitglied entfernen",
  "atlassianConnectors.action.pin-comment": "Jira-Kommentar anheften",
  "atlassianConnectors.action.notify-issue": "Jira-Vorgangsbenachrichtigung anfordern",
  "atlassianConnectors.action.request-cluster-index-snapshot":
    "Jira-Knotenindex-Snapshot anfordern",
  "atlassianConnectors.action.delete-cluster-node": "Jira-Clusterknoten löschen",
  "atlassianConnectors.action.mark-cluster-node-offline": "Jira-Clusterknoten offline setzen",
  "atlassianConnectors.action.approve-cluster-upgrade": "Jira-Clusterupgrade bestätigen",
  "atlassianConnectors.action.cancel-cluster-upgrade": "Jira-Clusterupgrade abbrechen",
  "atlassianConnectors.action.retry-cluster-upgrade": "Jira-Clusterupgrade erneut anfordern",
  "atlassianConnectors.action.start-cluster-upgrade": "Jira-Clusterupgrade starten",
  "atlassianConnectors.action.create-index-snapshot": "Jira-Index-Snapshot anfordern",
  "atlassianConnectors.action.start-reindex": "Jira-Neuindexierung anfordern",
  "atlassianConnectors.action.reindex-issues": "Jira-Vorgangsindexierung anfordern",
  "atlassianConnectors.action.process-reindex-requests": "Jira-Indexierungsaufträge verarbeiten",
  "atlassianConnectors.action.run-upgrade": "Verzögerte Jira-Upgradearbeiten anfordern",
  "atlassianConnectors.action.set-application-role": "Jira-Anwendungsrollengruppen ersetzen",
  "atlassianConnectors.action.set-application-roles":
    "Ausgewählte Jira-Anwendungsrollengruppen ersetzen",
  "atlassianConnectors.action.add-user-application": "Jira-Anwendungszugang hinzufügen",
  "atlassianConnectors.action.remove-user-application": "Jira-Anwendungszugang entfernen",
  "atlassianConnectors.action.set-user-columns": "Jira-Benutzerspalten setzen",
  "atlassianConnectors.action.reset-user-columns": "Jira-Benutzerspalten zurücksetzen",
  "atlassianConnectors.action.create-custom-field": "Benutzerdefiniertes Jira-Feld erstellen",
  "atlassianConnectors.action.delete-custom-fields": "Benutzerdefinierte Jira-Felder löschen",
  "atlassianConnectors.action.create-issue-type": "Jira-Vorgangstyp erstellen",
  "atlassianConnectors.action.update-issue-type": "Jira-Vorgangstyp ändern",
  "atlassianConnectors.action.delete-issue-type": "Jira-Vorgangstyp löschen",
  "atlassianConnectors.action.create-link-type": "Jira-Verknüpfungstyp erstellen",
  "atlassianConnectors.action.update-link-type": "Jira-Verknüpfungstyp ändern",
  "atlassianConnectors.action.delete-link-type": "Jira-Verknüpfungstyp löschen",
  "atlassianConnectors.action.reset-link-type-order": "Jira-Verknüpfungstypen sortieren",
  "atlassianConnectors.action.move-link-type": "Jira-Verknüpfungstyp verschieben",
  "atlassianConnectors.action.set-terminology": "Jira-Terminologie setzen",
  "chat.jira.systemAction.actorKey": "Beobachteter Schlüssel des handelnden Kontos",
  "chat.jira.systemAction.targetUser": "Schlüssel des ausgewählten Zielkontos",
  "chat.jira.systemAction.swapGroup": "Geprüfte Ersatzgruppe",
  "chat.jira.systemAction.requestedPresence": "Angeforderter Existenzzustand",
  "chat.jira.systemAction.observedPresence": "Unabhängig beobachteter Konfigurationszustand",
  "chat.jira.systemAction.directMembershipTarget": "Angeforderte direkte Gruppenzuordnung",
  "chat.jira.systemAction.observedPinned": "Unabhängig beobachteter angehefteter Kommentar",
  "chat.jira.systemAction.requestedPinned": "Angefordertes Anheften des Kommentars",
  "chat.jira.systemAction.notificationDigest": "Digest der Benachrichtigungsanforderung",
  "chat.jira.systemAction.recipientKey": "Angeforderter Empfängerschlüssel",
  "chat.jira.systemAction.requestedRecipientCount": "Anzahl ausdrücklich ausgewählter Empfänger",
  "chat.jira.systemAction.requestedIssueCount": "Anzahl ausgewählter Vorgänge",
  "chat.jira.systemAction.ackRequestId": "Auftrags-ID aus nativer Bestätigung",
  "chat.jira.systemAction.ackRequestCount": "In der Bestätigung zurückgegebene IDs",
  "chat.jira.systemAction.applicationRoleKey": "Schlüssel der ausgewählten Anwendungsrolle",
  "chat.jira.systemAction.selectedRoleCount": "Anzahl ausgewählter Anwendungsrollen",
  "chat.jira.systemAction.applicationTarget": "Angeforderter Anwendungszugang",
  "chat.jira.systemAction.resetTarget": "Angeforderte Spaltenrücksetzung",
  "chat.jira.systemAction.replacementType": "ID des geprüften Ersatzvorgangstyps",
  "chat.jira.systemAction.selectedFieldCount": "Anzahl ausgewählter benutzerdefinierter Felder",
  "chat.jira.systemAction.reviewedLinkTypeCount": "Länge der geprüften Verknüpfungstypfolge",
  "chat.jira.systemAction.originalTerm": "Ursprünglicher Begriff",
  "chat.jira.systemAction.selectedTermCount": "Anzahl ausgewählter Begriffe",
  "chat.jira.systemAction.maintenanceUnconfirmed":
    "Eine Wartungsbestätigung allein bestätigt weder Auftragsabschluss noch Indexinhalt, Clusterfolgen oder Löschung.",
  "chat.jira.systemAction.currentJobNotCorrelated":
    "Die Beobachtung des aktuellen oder letzten Auftrags beweist keine Zuordnung zu dieser Anforderung. Abschlussprozente oder Zeiteinheiten werden nicht abgeleitet.",
  "chat.jira.systemAction.groupConsequences":
    "Beobachtete Gruppenexistenz und Mitgliedschaft belegen keine wirksamen Berechtigungen oder sämtliche Folgen einer Einschränkungsübertragung.",
  "chat.jira.systemAction.inheritedMembership":
    "Die native Mitgliederliste enthält Untergruppen. Beobachtete Mitgliedschaft beweist keine direkte Zuordnung; Belegkennzeichen beschreiben die angeforderte direkte Mitgliedschaft.",
  "chat.jira.systemAction.directoryConsequences":
    "Konfiguration beweist keine wirksamen Benutzerrechte. Handelndes Konto und Zielkonto bleiben getrennt; unklare Auswirkungen dürfen nicht erneut ausgeführt werden.",
  "chat.jira.systemAction.namedUserLayout":
    "Dies ist die geordnete Spaltenansicht des ausgewählten Kontos; wiederholte IDs bleiben wiederholt. Eine Rücksetzbestätigung beweist keine Standardvererbung.",
  "chat.jira.systemAction.selectedRolesOnly":
    "Nur Gruppen und Standardgruppen der ausgewählten Anwendungsrollen werden ersetzt. Ausdrücklich leere Listen entfernen sie; ausgelassene Rollen gehören nicht zur Anforderung.",
  "chat.jira.systemAction.applicationAssignment":
    "Dies fordert Anwendungszugang für genau das geprüfte Konto und die geprüfte Anwendungsrolle an. Rollenkonfiguration und Empfangsbestätigung beweisen keinen wirksamen Zugriff des Kontos.",
  "chat.jira.systemAction.schemaConsequences":
    "Native Schemakonfiguration beweist keine vollständige Vorgangsmigration. Betroffene gespeicherte Formalregeln gelten weiterhin für tatsächliche Feld-, Typauswahl- und Elternverknüpfungsänderungen.",
  "chat.jira.systemAction.orderUnconfirmed":
    "Die geprüfte sichtbare Folge beweist weder Jiras dauerhafte Sortierung noch dessen Sortierregeln. Ein Index oder Name wird nicht als neue Identität behandelt.",
  "chat.jira.systemAction.notificationUnconfirmed":
    "Die native Antwort bestätigt nur eine Benachrichtigungsanforderung. Die Zustellung an Empfänger bleibt unbestätigt; bei Unklarheit nicht erneut senden.",
  "chat.jira.systemAction.pinScope":
    "Nur der genaue geprüfte Kommentar desselben Vorgangs wird angeheftet. Diese Aktion sendet keine Benachrichtigung und löst keinen anderen Kommentar.",
  "chat.jira.systemAction.requestIdsUnknown":
    "Bestätigte Auftrags-IDs wurden nicht geliefert. Daraus werden weder eine Auftragsidentität noch eine leere Warteschlange abgeleitet.",
  "chat.jira.systemAction.acceptAccess": "Globale Zugangsfolgen akzeptieren",
  "chat.jira.systemAction.reviewedUser": "Geprüftes Zielkonto: Schlüssel und nativer Benutzername",
  "chat.jira.systemAction.explicitRecipients":
    "Ausdrückliche Empfänger: Schlüssel und native Benutzernamen",
  "chat.jira.systemAction.observedInheritedMembership":
    "Geprüfte Mitgliedschaft einschließlich Untergruppen",
  "chat.jira.systemAction.reviewedComment": "Genauer geprüfter Kommentartext",
  "chat.jira.systemAction.reviewedVisibility": "Geprüfte Kommentarsichtbarkeit",
  "chat.jira.systemAction.subject": "Betreff der Benachrichtigung",
  "chat.jira.systemAction.plainBody": "Benachrichtigung als Klartext",
  "chat.jira.systemAction.acceptNotification": "Diese einmalige Benachrichtigung anfordern",
  "chat.jira.systemAction.reviewedNode": "Geprüfter nativer Knotenzustand",
  "chat.jira.systemAction.reviewedCluster": "Geprüfter nativer Clusterzustand",
  "chat.jira.systemAction.reviewedRunning": "Beobachteter laufender Snapshot-Auftrag",
  "chat.jira.systemAction.reviewedReindex":
    "Geprüfte Beobachtung der aktuellen oder letzten Indexierung",
  "chat.jira.systemAction.reviewedUpgrade": "Geprüfte native Upgrade-Beobachtung",
  "chat.jira.systemAction.reviewedIssues": "Genaue geprüfte Vorgangsidentitäten",
  "chat.jira.systemAction.acceptMaintenance": "Unbestätigte Wartungsfolgen akzeptieren",
  "chat.jira.systemAction.nativeKind": "Ausdrücklicher nativer Typ",
  "chat.jira.systemAction.indexComments": "Kommentare indexieren",
  "chat.jira.systemAction.indexHistory": "Änderungsverlauf indexieren",
  "chat.jira.systemAction.indexWorklogs": "Arbeitsprotokolle indexieren",
  "chat.jira.systemAction.roleReplacement":
    "Geprüfte und angeforderte Anwendungsrollenkonfiguration",
  "chat.jira.systemAction.roleReplacements": "Ausgewählte Rollenersetzungen",
  "chat.jira.systemAction.reviewedApplicationRole": "Geprüfte Anwendungsrollenkonfiguration",
  "chat.jira.systemAction.reviewedIssueType": "Vollständiger beobachteter Vorgangstyp-Prüfstand",
  "chat.jira.systemAction.reviewedAlternative":
    "Geprüfte Migrationsalternative (null übermittelt keine)",
  "chat.jira.systemAction.reviewedFields": "Geprüfte Identitäten benutzerdefinierter Felder",
  "chat.jira.systemAction.reviewedLinkType": "Geprüfte Verknüpfungstyp-Metadaten",
  "chat.jira.systemAction.reviewedLinkOrder": "Vollständige geprüfte Verknüpfungstypfolge",
  "chat.jira.systemAction.reviewedTerms": "Beide beobachteten Terminologieeinträge",
  "chat.jira.systemAction.requestedTerms": "Angeforderte native Begriffsersetzungen",
  "chat.jira.systemAction.acceptMigration": "Unbestätigte Migrationsfolgen akzeptieren",
  "chat.jira.systemAction.searcherKey": "Nativer Suchmodulschlüssel",
  "chat.jira.systemAction.explicitProjectIds": "Ausdrückliche nichtleere Projektkontext-IDs",
  "chat.jira.systemAction.inward": "Bezeichnung der eingehenden Beziehung",
  "chat.jira.systemAction.outward": "Bezeichnung der ausgehenden Beziehung",
  "chat.jira.systemAction.orderDirection": "Native alphabetische Sortierrichtung",
  "chat.jira.systemAction.newPosition": "Angeforderte native Position (ab 1)",
  "chat.jira.systemAction.nativePrincipalKey": "Nativer Konto- oder Anwendungsschlüssel",
  "chat.jira.systemAction.reviewedRole": "Geprüfte aktuelle Rollenkonfiguration",
  "chat.jira.systemAction.requestedRole": "Angeforderte vollständige Rollenkonfiguration",
  "chat.jira.systemAction.applicationGroups": "Anwendungsrollengruppen",
  "chat.jira.systemAction.defaultGroups": "Standardgruppen der Anwendungsrolle",
  "chat.jira.systemAction.subtask": "Beobachtete Unteraufgabenklassifikation",
  "chat.jira.systemAction.customField": "Beobachtete Klassifikation als benutzerdefiniertes Feld",
  "chat.jira.systemAction.originalPlural": "Ursprünglicher Pluralbegriff",
  "chat.jira.systemAction.newTerm": "Angeforderter kanonischer Begriff",
  "chat.jira.systemAction.newPlural": "Angeforderter kanonischer Plural",
  "chat.jira.systemAction.defaultTerm": "Beobachteter nativer Standardbegriff",
  "chat.jira.systemAction.nativeState": "Beobachteter nativer Zustand",
  "chat.jira.systemAction.observedAlive": "Beobachtetes Aktivitätskennzeichen des Knotens",
  "chat.jira.systemAction.buildNumber": "Beobachtete Buildnummer",
  "chat.jira.systemAction.version": "Beobachtete native Version",
  "chat.jira.systemAction.stateTimestamp": "Nativer Zeitwert der Zustandsänderung",
  "chat.jira.systemAction.reviewedBuild": "Beobachtete Buildmetadaten",
  "chat.jira.systemAction.taskObservation": "Art der nativen Auftragsbeobachtung",
  "chat.jira.systemAction.nativeProgress": "Nativer Fortschrittswert (Einheit nicht abgeleitet)",
  "chat.jira.systemAction.nativeSuccess": "Native Beobachtung des Auftragserfolgs",
  "chat.jira.systemAction.subTask": "Beobachtete aktuelle Teilaufgabe",
  "chat.jira.systemAction.finishTime": "Nativer Abschlusszeitwert",
  "chat.jira.systemAction.startTime": "Nativer Startzeitwert",
  "chat.jira.systemAction.submittedTime": "Nativer Einreichungszeitwert",
  "chat.jira.systemAction.upgradeObservation": "Art der nativen Upgrade-Beobachtung",
  "chat.jira.systemAction.upgradeOutcome": "Natives Upgrade-Ergebnis",
  "chat.jira.systemAction.duration": "Native Dauer (Einheit nicht abgeleitet)",
  "chat.jira.systemAction.nativeMessage": "Native Meldung",
  "chat.jira.systemAction.reviewAvailable": "Vollständiger nativer Vorgangstyp-Prüfstand verfügbar",
  "chat.jira.systemAction.reviewUnavailable":
    "Vollständiger nativer Vorgangstyp-Prüfstand nicht verfügbar",
  "atlassianConnectors.action.create-issue-type-scheme": "Jira-Vorgangstypschema erstellen",
  "atlassianConnectors.action.update-issue-type-scheme": "Jira-Vorgangstypschema ändern",
  "atlassianConnectors.action.delete-issue-type-scheme": "Jira-Vorgangstypschema löschen",
  "atlassianConnectors.action.add-issue-type-scheme-projects": "Jira-Schemaprojekte hinzufügen",
  "atlassianConnectors.action.set-issue-type-scheme-projects": "Jira-Schemaprojekte ersetzen",
  "atlassianConnectors.action.clear-issue-type-scheme-projects": "Jira-Schemaprojekte leeren",
  "atlassianConnectors.action.remove-issue-type-scheme-project": "Jira-Schemaprojekt entfernen",
  "atlassianConnectors.action.create-priority-scheme": "Jira-Prioritätsschema erstellen",
  "atlassianConnectors.action.update-priority-scheme": "Jira-Prioritätsschema ändern",
  "atlassianConnectors.action.delete-priority-scheme": "Jira-Prioritätsschema löschen",
  "atlassianConnectors.action.create-workflow-scheme": "Jira-Workflowschema erstellen",
  "atlassianConnectors.action.update-workflow-scheme": "Jira-Workflowschema ändern",
  "atlassianConnectors.action.delete-workflow-scheme": "Jira-Workflowschema löschen",
  "atlassianConnectors.action.create-workflow-scheme-draft": "Jira-Workflowschemaentwurf erstellen",
  "atlassianConnectors.action.update-workflow-scheme-draft": "Jira-Workflowschemaentwurf ändern",
  "atlassianConnectors.action.delete-workflow-scheme-draft": "Jira-Workflowschemaentwurf löschen",
  "atlassianConnectors.action.set-workflow-scheme-default": "Jira-Schema-Standardworkflow setzen",
  "atlassianConnectors.action.delete-workflow-scheme-default":
    "Jira-Schema-Standardworkflow entfernen",
  "atlassianConnectors.action.set-workflow-scheme-draft-default":
    "Jira-Entwurfsstandardworkflow setzen",
  "atlassianConnectors.action.delete-workflow-scheme-draft-default":
    "Jira-Entwurfsstandardworkflow entfernen",
  "atlassianConnectors.action.set-workflow-scheme-issue-type":
    "Jira-Schema-Vorgangstypzuordnung setzen",
  "atlassianConnectors.action.delete-workflow-scheme-issue-type":
    "Jira-Schema-Vorgangstypzuordnung entfernen",
  "atlassianConnectors.action.set-workflow-scheme-draft-issue-type":
    "Jira-Entwurfs-Vorgangstypzuordnung setzen",
  "atlassianConnectors.action.delete-workflow-scheme-draft-issue-type":
    "Jira-Entwurfs-Vorgangstypzuordnung entfernen",
  "atlassianConnectors.action.set-workflow-scheme-workflow":
    "Jira-Schema-Workflowreferenzen ersetzen",
  "atlassianConnectors.action.delete-workflow-scheme-workflow":
    "Jira-Schema-Workflowreferenzen entfernen",
  "atlassianConnectors.action.set-workflow-scheme-draft-workflow":
    "Jira-Entwurfs-Workflowreferenzen ersetzen",
  "atlassianConnectors.action.delete-workflow-scheme-draft-workflow":
    "Jira-Entwurfs-Workflowreferenzen entfernen",
  "atlassianConnectors.action.set-application-property": "Jira-Anwendungseigenschaft setzen",
  "atlassianConnectors.action.set-system-columns": "Jira-Systemspalten setzen",
  "atlassianConnectors.action.set-instance-base-url": "Jira-Instanz-Basis-URL setzen",
  "atlassianConnectors.action.set-read-only-mode": "Jira-Schreibschutzkonfiguration setzen",
  "atlassianConnectors.action.jira.email-template-pack": "Jira-E-Mail-Vorlagenexport prüfen",
  "atlassianConnectors.action.upload-email-template-pack": "Jira-E-Mail-Vorlagenpaket hochladen",
  "atlassianConnectors.action.apply-email-template-pack":
    "Bereitgestellte Jira-E-Mail-Vorlagen anwenden",
  "atlassianConnectors.action.revert-email-template-pack":
    "Jira-Standard-E-Mail-Vorlagen wiederherstellen",
  "chat.jira.schemeWrite.reviewedScheme": "Vollständiger geprüfter Schemaprüfstand",
  "chat.jira.schemeWrite.reviewedDraft": "Vollständiger geprüfter Entwurfsprüfstand",
  "chat.jira.schemeWrite.issueTypeOrder": "Vollständige geordnete Vorgangstyp-IDs",
  "chat.jira.schemeWrite.defaultIssueType": "Konfigurierte Standardvorgangstyp-ID",
  "chat.jira.schemeWrite.priorityOrder": "Vollständige geordnete Prioritäts-IDs",
  "chat.jira.schemeWrite.reviewedProjects": "Vollständige geprüfte Projektzuordnungen",
  "chat.jira.schemeWrite.requestedProjects": "Angeforderte Projektzuordnungen",
  "chat.jira.schemeWrite.projectTargetCount": "Anzahl geprüfter oder angeforderter Projekte",
  "chat.jira.schemeWrite.configuredDefault": "Konfigurierter Standardworkflow",
  "chat.jira.schemeWrite.mappings": "Vollständige ausdrückliche Vorgangstypzuordnungen",
  "chat.jira.schemeWrite.originalMappings": "Vollständige ursprüngliche Vorgangstypzuordnungen",
  "chat.jira.schemeWrite.requestedDefaultMapping": "Angeforderte ausdrückliche Standardzuordnung",
  "chat.jira.schemeWrite.draftFlag": "Natives Entwurfskennzeichen",
  "chat.jira.schemeWrite.defaultScheme": "Natives Kennzeichen für das globale Standardschema",
  "chat.jira.schemeWrite.draftId": "Beobachtete Entwurfsschema-ID",
  "chat.jira.schemeWrite.configurationOnly":
    "Konfigurationsdaten belegen weder Bereitstellung, Vorgangsmigration, wirksame Berechtigungen noch sämtliche Projektfolgen.",
  "chat.jira.schemeWrite.baseOnly":
    "Konfiguration des Basisschemas; das Kennzeichen ohne Entwurf belegt weder Veröffentlichung noch Inaktivität.",
  "chat.jira.schemeWrite.draftOnly":
    "Nur Entwurfskonfiguration; keine Veröffentlichung oder Statusmigration.",
  "chat.jira.schemeWrite.configuredNotEffective":
    "Ein konfigurierter Standard unterscheidet sich von Jiras wirksamem Rückfallwert. Fehlende Angaben sind weder null noch eine leere Zuordnung.",
  "chat.jira.schemeWrite.mappingRequested": "Angeforderter Zuordnungszustand: vorhanden",
  "chat.jira.schemeWrite.mappingRemovalRequested": "Angeforderter Zuordnungszustand: entfernt",
  "chat.jira.schemeWrite.associationConsequences":
    "Projekt-IDs beschreiben geprüfte oder angeforderte Konfiguration, keine vollständige sichtbare Vorgangsmenge und keine nachgewiesenen Standardschemafolgen.",
  "chat.jira.schemeWrite.replaceMappings":
    "Die übergebene Zuordnungsliste ersetzt sämtliche ausdrücklichen Zuordnungen; eine leere Liste entfernt sie.",
  "chat.jira.schemeWrite.replaceProjects":
    "Dies ersetzt oder leert die vollständige Projektzuordnung; eine leere Liste ist beabsichtigt.",
  "chat.jira.schemeWrite.consequencesUnconfirmed":
    "Native Bestätigung und lesbare Konfiguration bestätigen nicht unabhängig sämtliche Folgen dieser Operation.",
  "chat.jira.schemeWrite.removeConfiguredDefault":
    "Konfigurierten Standard entfernen (ausdrücklich null); kein wirksamer Rückfallwert wird erfunden.",
  "chat.jira.schemeWrite.reviewAvailable": "Vollständiger nativer Schemaprüfstand verfügbar",
  "chat.jira.schemeWrite.reviewUnavailable":
    "Vollständiger nativer Schemaprüfstand nicht verfügbar",
  "chat.jira.schemeWrite.mappingCount": "Anzahl ausdrücklicher Zuordnungen",
  "chat.jira.schemeWrite.mapping": "Ausdrückliche Zuordnung von Vorgangstyp zu Workflow",
  "chat.jira.schemeWrite.originalMapping": "Ursprüngliche Zuordnung von Vorgangstyp zu Workflow",
  "chat.jira.adminReview.emptyList": "Ausdrücklich leere Liste (0 Einträge)",
  "chat.jira.adminReview.instanceWide": "Instanzweite Konfigurationsänderung akzeptieren",
  "chat.jira.instanceWrite.propertyKey": "Nativer Anwendungseigenschaftsschlüssel",
  "chat.jira.instanceWrite.valueDigest": "SHA-256 des angeforderten nativen Werts",
  "chat.jira.instanceWrite.reviewedValue": "Geprüfter typisierter nativer Wert",
  "chat.jira.instanceWrite.requestedValue": "Angeforderter typisierter nativer Wert",
  "chat.jira.instanceWrite.reviewedColumns": "Vollständige geprüfte Systemspaltenfolge",
  "chat.jira.instanceWrite.requestedColumns": "Vollständige angeforderte Systemspaltenfolge",
  "chat.jira.instanceWrite.columnPosition": "Systemspaltenposition und ID",
  "chat.jira.instanceWrite.reviewedBaseUrl": "Geprüfte native Basis-URL (nur Vergleich)",
  "chat.jira.instanceWrite.requestedBaseUrl":
    "Angeforderte native Basis-URL (kein Verbindungsziel)",
  "chat.jira.instanceWrite.baseUrlDigest": "SHA-256 der angeforderten Basis-URL",
  "chat.jira.instanceWrite.reviewedReadOnly": "Geprüftes natives Schreibschutzkennzeichen",
  "chat.jira.instanceWrite.requestedReadOnly": "Angefordertes natives Schreibschutzkennzeichen",
  "chat.jira.instanceWrite.observedReadOnly": "Unabhängig beobachtetes Schreibschutzkennzeichen",
  "chat.jira.instanceWrite.baseUrlConsequences":
    "Globale URL-, Proxy-, Routing- und Benachrichtigungsfolgen bleiben unbestätigt; das vertrauenswürdige Verbindungsziel ändert sich nicht.",
  "chat.jira.instanceWrite.noNavigation":
    "URLs sind wörtliche Prüfmetadaten, niemals Navigationslinks oder neue Anfrageziele.",
  "chat.jira.instanceWrite.noEnforcementProof":
    "Das native Kennzeichen ist Konfiguration, kein Beweis, dass jeder wirksame Schreibpfad gesperrt oder freigegeben ist.",
  "chat.jira.instanceWrite.systemSequence":
    "Vollständige Systemstandardfolge ersetzen; Reihenfolge und wiederholte IDs bleiben erhalten. Daraus folgt keine Änderung einzelner Benutzer- oder Filteransichten.",
  "chat.jira.instanceWrite.closedProperties":
    "Nur die vier dokumentierten nicht geheimen Anwendungseigenschaften sind schreibbar; false und leerer Text behalten ihre genaue Bedeutung.",
  "chat.jira.instanceWrite.configuredBaseUrlUnavailable":
    "Sichere native Basis-URL-Prüfmetadaten nicht verfügbar",
  "chat.jira.emailPack.connectedSource": "Verbundene Quelldatei",
  "chat.jira.emailPack.connectedPath": "Pfad innerhalb der verbundenen Auswahl",
  "chat.jira.emailPack.sourceKind": "Governancegebundene Quellenart",
  "chat.jira.emailPack.reviewedFile": "Genauer Dateiintegritätsprüfstand",
  "chat.jira.emailPack.rawDigest": "SHA-256 der rohen ZIP-Datei",
  "chat.jira.emailPack.byteCount": "Byteanzahl",
  "chat.jira.emailPack.manifest": "SHA-256 des vollständigen kanonischen Eintragsmanifests",
  "chat.jira.emailPack.priorManifest": "Geprüfter SHA-256 des aktiven Eintragsmanifests",
  "chat.jira.emailPack.observedManifest":
    "Unabhängig beobachteter SHA-256 des aktiven Eintragsmanifests",
  "chat.jira.emailPack.entryCount": "Vollständige Anzahl exportierter Einträge",
  "chat.jira.emailPack.entryPath": "Archiveintragspfad (nur Daten)",
  "chat.jira.emailPack.entryDigest": "SHA-256 des Archiveintrags",
  "chat.jira.emailPack.acceptStaged":
    "Ersetzung des bereitgestellten Jira-Vorlagenordners akzeptieren",
  "chat.jira.emailPack.acceptGlobal": "Globale Ersetzung der Benachrichtigungsvorlagen akzeptieren",
  "chat.jira.emailPack.acceptUnverifiedStaged":
    "Akzeptieren, dass Jira das bereitgestellte Paket nicht atomar identifizieren kann",
  "chat.jira.emailPack.integrityNotAuthority":
    "Die genauen Bytes müssen zu einem servereigenen Prüfstand passen. Diese Integritätsprüfung bewahrt die bestehenden Freigaberegeln des gewählten Modus; Modelldateimetadaten erteilen niemals Autorität.",
  "chat.jira.emailPack.unconfirmed":
    "Das bereitgestellte Paket oder sämtliche globalen Vorlagenfolgen können nicht unabhängig bestätigt werden. Bekannte Prüfsummen bleiben erhalten; unsichere Operationen niemals wiederholen.",
  "chat.jira.emailPack.noDelivery":
    "Es wird keine E-Mail-Zustellung behauptet. Vorlageninhalte werden hier weder angezeigt noch ausgeführt.",
  "chat.jira.emailPack.metadataOnly":
    "Nur vollständige begrenzte Archivmetadaten; rohe ZIP-Identität und kanonische Eintragsidentität sind verschieden und belegen beide keine Bereitstellungsidentität.",
  "chat.jira.emailPack.exportSideEffect":
    "Jira erstellt für diesen Lesezugriff eine temporäre Export-ZIP auf seinem Server; aktive Vorlagen werden nicht ersetzt.",
  "chat.jira.emailPack.metadataUnavailable":
    "Vollständige Archivmetadaten nicht verfügbar; weder ein leeres Paket noch fehlende Einträge werden daraus abgeleitet.",
  "atlassianConnectors.action.create-permission-scheme": "Jira-Berechtigungsschema erstellen",
  "atlassianConnectors.action.update-permission-scheme": "Jira-Berechtigungsschema ändern",
  "atlassianConnectors.action.delete-permission-scheme": "Jira-Berechtigungsschema löschen",
  "atlassianConnectors.action.add-permission-grant": "Jira-Berechtigungseintrag hinzufügen",
  "atlassianConnectors.action.delete-permission-grant": "Jira-Berechtigungseintrag löschen",
  "atlassianConnectors.action.set-permission-scheme-attribute":
    "Jira-Berechtigungsschema-Attribut setzen",
  "atlassianConnectors.action.create-role": "Jira-Rolle erstellen",
  "atlassianConnectors.action.update-role": "Jira-Rolle ändern",
  "atlassianConnectors.action.replace-role": "Jira-Rollenmetadaten ersetzen",
  "atlassianConnectors.action.delete-role": "Jira-Rolle löschen",
  "atlassianConnectors.action.add-role-default-actors": "Jira-Rollenvorgaben hinzufügen",
  "atlassianConnectors.action.delete-role-default-actor": "Jira-Rollenvorgabe entfernen",
  "atlassianConnectors.action.add-project-role-actors": "Jira-Projektrollenakteure hinzufügen",
  "atlassianConnectors.action.set-project-role-actors": "Jira-Projektrollenakteure ersetzen",
  "atlassianConnectors.action.delete-project-role-actor": "Jira-Projektrollenakteur entfernen",
  "chat.jira.accessWrite.reviewedScheme":
    "Geprüftes Berechtigungsschema mit vollständigen Einträgen",
  "chat.jira.accessWrite.permissions": "Angeforderte vollständige Berechtigungseinträge",
  "chat.jira.accessWrite.reviewedGrants": "Vollständige geprüfte Berechtigungseinträge",
  "chat.jira.accessWrite.requestedPresent": "Angeforderter Ressourcenzustand: vorhanden",
  "chat.jira.accessWrite.requestedAbsent": "Angeforderter Ressourcenzustand: nicht vorhanden",
  "chat.jira.accessWrite.addActors": "Angeforderte Änderung: ausgewählte Akteure hinzufügen",
  "chat.jira.accessWrite.replaceActorTarget":
    "Angeforderte Änderung: vollständige Akteursmenge ersetzen",
  "chat.jira.accessWrite.removeActor": "Angeforderte Änderung: ausgewählten Akteur entfernen",
  "chat.jira.accessWrite.grant": "Angeforderter Berechtigungseintrag",
  "chat.jira.accessWrite.holder": "Nativer Berechtigungsinhaber",
  "chat.jira.accessWrite.nativeType": "Nativer Inhaber- oder Akteurstyp",
  "chat.jira.accessWrite.attributeKey": "Attributschlüssel des Berechtigungsschemas",
  "chat.jira.accessWrite.reviewedAttribute": "Geprüfter nativer Attributtext",
  "chat.jira.accessWrite.requestedAttribute": "Angeforderter boolescher Attributwert",
  "chat.jira.accessWrite.observedAttribute": "Unabhängig bestätigter boolescher Attributwert",
  "chat.jira.accessWrite.reviewedRole": "Geprüfte Rollenmetadaten",
  "chat.jira.accessWrite.reviewedActors": "Vollständige geprüfte Akteursmenge",
  "chat.jira.accessWrite.reviewedSwapRole": "Geprüfte Ersatzrolle",
  "chat.jira.accessWrite.reviewedSwapActors": "Vollständige geprüfte Akteure der Ersatzrolle",
  "chat.jira.accessWrite.swapRoleId": "ID der Ersatzrolle",
  "chat.jira.accessWrite.principals": "Angeforderte Akteure nach Namensraum",
  "chat.jira.accessWrite.users": "Benutzer: nativer Schlüssel und Benutzername",
  "chat.jira.accessWrite.groups": "Gruppen: genaue native Namen",
  "chat.jira.accessWrite.userKey": "Angeforderter Benutzerschlüssel",
  "chat.jira.accessWrite.groupName": "Angeforderter Gruppenname",
  "chat.jira.accessWrite.userCount": "Anzahl angeforderter Benutzer",
  "chat.jira.accessWrite.groupCount": "Anzahl angeforderter Gruppen",
  "chat.jira.accessWrite.emptySet": "Ausdrücklich leere Menge (0 Einträge)",
  "chat.jira.accessWrite.admin":
    "Erfordert eine ausdrückliche Jira-Administrationsfreigabe; Vollzugriff allein erteilt keine Administration.",
  "chat.jira.accessWrite.holderNamespaces":
    "Berechtigungsinhaber behalten ihren genauen nativen Typ und Parameter. Gruppe, Benutzer, Projektrolle und benutzerdefiniertes Feld sind verschiedene Namensräume; Konfiguration belegt keine wirksamen Rechte einer Person.",
  "chat.jira.accessWrite.principalNamespaces":
    "Benutzerschlüssel und Benutzername werden gemeinsam geprüft; Gruppennamen bilden einen eigenen Namensraum. Die ausgewählten Akteure belegen weder Gruppenmitgliedschaft noch wirksame Rechte.",
  "chat.jira.accessWrite.replaceGrants":
    "Die übergebene Liste ersetzt ALLE Berechtigungseinträge. Eine leere Liste entfernt sie alle; native Eintrags-IDs können sich ändern.",
  "chat.jira.accessWrite.retainGrants":
    "Es wurde keine Ersatzliste übergeben. Bestehende Berechtigungseinträge bleiben erhalten.",
  "chat.jira.accessWrite.replaceActors":
    "Beide übergebenen Namensräume ersetzen die vollständige Akteursmenge dieser Projektrolle. Zwei leere Listen entfernen ALLE Akteure aus dieser Projektrolle.",
  "chat.jira.accessWrite.actorTargets":
    "Akteurslisten benennen angeforderte Ziele, keine unabhängig bestätigte Mitgliedschaft oder wirksamen Rechte.",
  "chat.jira.accessWrite.actorUnconfirmed":
    "Nach Empfangsbestätigung einer Akteursänderung bleibt die Prüfung unvollständig, auch wenn die sichtbare Konfiguration übereinstimmt.",
  "chat.jira.accessWrite.roleDeleteUnconfirmed":
    "Die Rollenlöschung bleibt nach Empfangsbestätigung unbestätigt: Vollständige Zuordnungs- und Berechtigungsfolgen lassen sich nicht nachweisen.",
  "chat.jira.accessWrite.schemeDeleteUnconfirmed":
    "Die Schemalöschung bleibt nach Empfangsbestätigung unbestätigt: Abwesenheit allein belegt nicht alle Folgen für Projektzuordnungen und Berechtigungen.",
  "chat.jira.accessWrite.ackUnconfirmed":
    "Diese Aktion kann nach Empfangsbestätigung nicht als unabhängig bestätigt gemeldet werden. Bekannte IDs bleiben erhalten; die Aktion wird niemals automatisch wiederholt.",
  "chat.jira.accessWrite.reviewAvailable":
    "Nativer Rollenprüfstand verfügbar. Vollständigkeit der Akteure und wirksame Rechte bleiben getrennt.",
  "chat.jira.accessWrite.reviewUnavailable":
    "Vollständiger nativer Rollenprüfstand nicht verfügbar. Fehlende Metadaten sind kein leerer Wert.",
  "atlassianConnectors.action.epic-remove-issues": "Vorgänge aus Jira-Epics entfernen",
  "atlassianConnectors.action.rank-epic": "Jira-Epic einordnen",
  "atlassianConnectors.action.rank-issues": "Jira-Vorgänge einordnen",
  "atlassianConnectors.action.set-issue-estimation": "Jira-Vorgang schätzen",
  "atlassianConnectors.action.upsert-version-remote-link": "Externen Jira-Versionslink setzen",
  "atlassianConnectors.action.upsert-version-remote-link-by-global-id":
    "Externen Jira-Versionslink über globale ID setzen",
  "atlassianConnectors.action.delete-version-remote-link": "Externen Jira-Versionslink löschen",
  "atlassianConnectors.action.delete-version-remote-links":
    "Alle externen Jira-Versionslinks löschen",
  "atlassianConnectors.action.create-project-category": "Jira-Projektkategorie erstellen",
  "atlassianConnectors.action.update-project-category": "Jira-Projektkategorie aktualisieren",
  "atlassianConnectors.action.delete-project-category": "Jira-Projektkategorie löschen",
  "chat.jira.planning.categoryId": "Projektkategorie-ID",
  "chat.jira.planning.nativeId": "Native ID",
  "chat.jira.planning.anchorId": "ID des Anker-Vorgangs",
  "chat.jira.planning.anchorKey": "Anker-Vorgang",
  "chat.jira.planning.anchorEpic": "Anker-Epic",
  "chat.jira.planning.epicSelection": "Ausgewähltes Epic",
  "chat.jira.planning.rankField": "Geprüfte native Rangfeldnummer",
  "chat.jira.planning.direction": "Angeforderte relative Richtung",
  "chat.jira.planning.before": "Vor dem ausgewählten Anker",
  "chat.jira.planning.after": "Nach dem ausgewählten Anker",
  "chat.jira.planning.reviewedAnchorRank": "Geprüfter opaker Rang des Ankers",
  "chat.jira.planning.reviewedRank": "Geprüfter opaker Rang",
  "chat.jira.planning.reviewedEmptyRank": "Ausdrücklich beobachteter leerer Rang (null)",
  "chat.jira.planning.reviewedIssues": "Geprüfte Vorgänge in der angeforderten Reihenfolge",
  "chat.jira.planning.reviewedEpic": "Geprüftes aktuelles Epic",
  "chat.jira.planning.reviewedNoEpic": "Ausdrücklich ohne Epic beobachtet (null)",
  "chat.jira.planning.epicTargetAbsent":
    "Angefordertes Ziel: keine Epic-Zuordnung. Ein unsicherer Beleg beweist die Entfernung nicht.",
  "chat.jira.planning.epicRemovalHelp":
    "Nur die ausgewählten Vorgänge werden aus ihren geprüften Epics entfernt. Ein bekanntes null-Epic unterscheidet sich von einer nicht lesbaren Zuordnung. Formale Vorgangsregeln gelten weiterhin vor dem Schreiben.",
  "chat.jira.planning.rankUnconfirmed":
    "Die Einordnung bleibt nach Empfangsbestätigung unbestätigt: der sichtbare Board-Ausschnitt und opake Rangwerte beweisen keine globale Reihenfolge. Native Teilergebnisse können nur einige Vorgänge betreffen. Die Aktion nicht wiederholen.",
  "chat.jira.planning.observedEstimate": "Unabhängig bestätigter Schätzwert",
  "chat.jira.planning.requestedEstimate":
    "Angeforderter Schätzwert; Bestätigung hängt vom Ergebnis ab",
  "chat.jira.planning.reviewedEstimate": "Geprüfter aktueller nativer Schätzwert",
  "chat.jira.planning.reviewedEmptyEstimate":
    "Ausdrücklich beobachteter leerer Schätzwert (null); dies fordert keine Löschung an",
  "chat.jira.planning.inputUnit": "Angeforderte Eingabeeinheit",
  "chat.jira.planning.minutes": "Minuten",
  "chat.jira.planning.seconds": "Native Verifikationseinheit: Sekunden",
  "chat.jira.planning.nativeBoardNumber":
    "Native Board-Zahl; keine Punkte- oder Zeiteinheit abgeleitet",
  "chat.jira.planning.unitUnknown": "Schätzeinheit unbekannt",
  "chat.jira.planning.estimateInputHelp":
    "Der angeforderte Dezimaltext wird als nativer Wert gesendet. Die ursprüngliche Schätzung nimmt Minuten entgegen und wird unabhängig in Sekunden geprüft; andere Board-Zahlen bedeuten keine Story Points. Null bezeichnet einen geprüften leeren Wert, keine unterstützte Löschanforderung. Restschätzungs- und Zeiterfassungsfolgen werden nicht abgeleitet.",
  "chat.jira.versionLinkWrite.reviewedLinks": "Vollständige geprüfte Versionslink-Menge",
  "chat.jira.versionLinkWrite.reviewedEmpty":
    "Die vollständige geprüfte Versionslink-Menge ist leer.",
  "chat.jira.versionLinkWrite.deleteAll": "Jeden Link im geprüften Versionskontext löschen",
  "chat.jira.versionLinkWrite.completeSet":
    "Eine Bestätigung erfordert die vollständige unabhängig lesbare Linkmenge derselben Version und unveränderte erhaltene Werte. Ein fehlender Link oder 404 allein beweist keine Löschung; bekannte globale IDs bleiben Klartext.",
  "chat.jira.versionLinkWrite.replaceValue":
    "Ein angegebener Wert ersetzt den vollständigen Linkwert. Typisiertes null, false, 0, leerer Text und leere Container sind echte Werte. Keine URL wird verfolgt und Text wird nicht erneut als JSON ausgewertet.",
  "chat.jira.versionLinkWrite.identityAvailable":
    "Diese Zeile hat eine gebundene native globale ID; die vollständige Menge und der Wert müssen weiterhin geprüft werden.",
  "chat.jira.versionLinkWrite.identityUnavailable":
    "Native globale ID nicht verfügbar: ein Name oder eine opake self-URL identifiziert keinen Link für eine Schreibaktion.",
  "chat.jira.categoryWrite.reviewed": "Vollständige geprüfte Projektkategorie",
  "chat.jira.categoryWrite.acceptUnconfirmed":
    "Löschung ohne unabhängig belegte Zuordnungsfolgen akzeptieren",
  "chat.jira.categoryWrite.admin":
    "Dies erfordert eine ausdrückliche Jira-Administrationsfreigabe und Jiras eigene native Administrationsberechtigung. Zugangsdaten oder Vollzugriff allein sind keine solche Freigabe.",
  "chat.jira.categoryWrite.metadataOnly":
    "Nur Metadaten der Projektkategorie werden geändert. Eine leere angeforderte Beschreibung löscht diesen Text; dies erzeugt keine Vorgangsregel und gewährt keinen Projektzugriff.",
  "chat.jira.categoryWrite.deleteUnconfirmed":
    "Die Kategorienlöschung bleibt nach Empfangsbestätigung unbestätigt. Auslassung aus sichtbaren Listen und 404 belegen nicht sämtliche Löschungs- oder Projektzuordnungsfolgen. Bekannte ID und angeforderte Abwesenheit bleiben gespeichert; nicht wiederholen.",
  "atlassianConnectors.action.replace-sprint": "Jira-Sprintmetadaten ersetzen",
  "atlassianConnectors.action.delete-sprint": "Jira-Sprint löschen",
  "atlassianConnectors.action.swap-sprints": "Jira-Sprints tauschen",
  "atlassianConnectors.action.unmap-sprints":
    "Synchronisierung ausgewählter Jira-Sprints entfernen",
  "atlassianConnectors.action.unmap-all-sprints": "Synchronisierung aller Jira-Sprints entfernen",
  "chat.jira.sprintLifecycle.originBoard": "Ursprungsboard-ID",
  "chat.jira.sprintLifecycle.swapSprint": "ID des anderen Sprints",
  "chat.jira.sprintLifecycle.sampleIds":
    "Sprint-IDs der geprüften Stichprobe (nicht alle betroffenen Sprints)",
  "chat.jira.sprintLifecycle.selectedIds": "Ausgewählte Sprint-IDs",
  "chat.jira.sprintLifecycle.reviewedSprint": "Geprüfte aktuelle Sprintmetadaten",
  "chat.jira.sprintLifecycle.replacement": "Vollständiger angeforderter Sprint-Ersatz",
  "chat.jira.sprintLifecycle.reviewedDestination": "Geprüfte Metadaten des Zielsprints",
  "chat.jira.sprintLifecycle.reviewedSwap": "Geprüfte Metadaten des anderen Sprints",
  "chat.jira.sprintLifecycle.visibleOrder":
    "Vollständige für diesen Akteur sichtbare geprüfte Reihenfolge",
  "chat.jira.sprintLifecycle.reviewedSelection": "Geprüfte ausgewählte Sprints",
  "chat.jira.sprintLifecycle.reviewedSample":
    "Geprüfte Stichprobe; begrenzt nicht die instanzweite Wirkung",
  "chat.jira.sprintLifecycle.confirmInstanceWide":
    "Bereinigung der gesamten Jira-Instanz bestätigen",
  "chat.jira.sprintLifecycle.autoStartStop": "Automatischer Start und Stopp",
  "chat.jira.sprintLifecycle.incompleteDestination": "Zielsprint-ID für unvollständige Vorgänge",
  "chat.jira.sprintLifecycle.synced": "Natives Synchronisierungskennzeichen",
  "chat.jira.sprintLifecycle.metadataOmitted": "Native Metadaten ausgelassen; Wert unbekannt.",
  "chat.jira.sprintLifecycle.snapshotAvailable":
    "Nativer Sprint-Prüfstand: ausgelassene Felder bleiben unbekannt. Dieser Prüfstand belegt nicht den vollständigen Bestand betroffener Vorgänge.",
  "chat.jira.sprintLifecycle.snapshotUnavailable":
    "Ein vollständiger nativer Sprint-Prüfstand ist nicht verfügbar; gewöhnliche lesbare Sprintfakten bleiben sichtbar.",
  "chat.jira.sprintLifecycle.clearValue":
    "Angeforderter Ersatz: diesen nullable Wert löschen (null).",
  "chat.jira.sprintLifecycle.requestedUnsynced":
    "Angefordertes Ziel: Synchronisierungskennzeichen falsch.",
  "chat.jira.sprintLifecycle.replacementLimit":
    "Die Bestätigung gilt nur für unabhängig beobachtete Ersatzmetadaten. Auswirkungen auf Vorgangszuordnungen durch Abschließen oder automatische Lebenszyklusänderungen bleiben unbestätigt.",
  "chat.jira.sprintLifecycle.fullReplacement":
    "Dies ersetzt jedes übergebene Sprintfeld; ausdrückliches null löscht nullable Werte. Native Identität, Ursprungsboard und beobachtete Synchronisierung bleiben erhalten. Abschließen oder automatische Lebenszyklusänderungen können Vorgangszuordnungen beeinflussen; ihre vollständige Wirkung bleibt unbestätigt.",
  "chat.jira.sprintLifecycle.deleteUnconfirmed":
    "Jira verschiebt die Vorgänge des Sprints ins Backlog. Löschung und vollständige Vorgangsneuzuordnung bleiben nach Empfangsbestätigung unbestätigt; sichtbare Vorgänge oder eine 404 belegen nicht die gesamte Wirkung.",
  "chat.jira.sprintLifecycle.swapUnconfirmed":
    "Die geprüfte Reihenfolge ist nur für diesen Akteur sichtbar. Der Tausch bleibt unbestätigt, weil Jira keine unabhängigen absoluten Positionen aller Sprints bereitstellt.",
  "chat.jira.sprintLifecycle.selectedOnly":
    "Nur die Synchronisierung der genau ausgewählten Sprints wird geändert. Vorgangszuordnungen und Ursprungsboard bleiben durch diesen Vorgang unverändert.",
  "chat.jira.sprintLifecycle.instanceWide":
    "UNUMKEHRBARE INSTANZWEITE BEREINIGUNG: Jeder Sprint dieser Jira-Instanz ist betroffen, auch außerhalb der geprüften Stichprobe. Ausdrückliche Jira-Administrationsautorität ist erforderlich. Die Stichprobe ist weder Gesamtbestand noch Schreibbegrenzung; die gesamte Wirkung bleibt unbestätigt.",
  "chat.jira.sprintLifecycle.experimental":
    "Dies nutzt Jiras experimentelle Synchronisierungs-API über Keikos feste serverseitige Freigabe. Diese Argumente wählen keine Anfrageheader oder weiteren Endpunkte aus.",
  "atlassianConnectors.action.add-default-screen-field":
    "Feld zum Jira-Standardbildschirm hinzufügen",
  "atlassianConnectors.action.add-screen-tab-field": "Feld zum Jira-Bildschirmtab hinzufügen",
  "atlassianConnectors.action.remove-screen-tab-field": "Feld aus Jira-Bildschirmtab entfernen",
  "atlassianConnectors.action.move-screen-tab-field": "Feld im Jira-Bildschirmtab umordnen",
  "atlassianConnectors.action.set-screen-field-show-when-empty":
    "Jira-Feldanzeige bei leerem Wert festlegen",
  "atlassianConnectors.action.move-screen-tab": "Jira-Bildschirmtab umordnen",
  "atlassianConnectors.action.delete-board": "Jira-Board löschen",
  "atlassianConnectors.action.set-board-refined-velocity":
    "Verfeinerte Velocity des Jira-Boards festlegen",
  "chat.jira.configuration.fieldId": "Feld-ID",
  "chat.jira.configuration.fieldType": "Nativer Feldtyp",
  "chat.jira.configuration.reviewedTabs": "Vollständige geprüfte Tabs in ihrer genauen Reihenfolge",
  "chat.jira.configuration.reviewedFields":
    "Vollständige geprüfte Felder in ihrer genauen Reihenfolge",
  "chat.jira.configuration.reviewedFieldName": "Geprüfter Feldname",
  "chat.jira.configuration.acceptDefault": "Unbestätigtes Standardziel von Jira akzeptieren",
  "chat.jira.configuration.showWhenEmpty": "Feld bei leerem Wert anzeigen",
  "chat.jira.configuration.reviewedBoardName": "Geprüfter Boardname",
  "chat.jira.configuration.reviewedBoardType": "Geprüfter Boardtyp",
  "chat.jira.configuration.reviewedFilter": "Geprüfte Boardfilter-ID",
  "chat.jira.configuration.reviewedVelocity": "Geprüfte Einstellung der verfeinerten Velocity",
  "chat.jira.configuration.requestedVelocity": "Angeforderte Einstellung der verfeinerten Velocity",
  "chat.jira.configuration.zeroBasedPosition": "Angeforderte Tabposition (nullbasiert)",
  "chat.jira.configuration.zeroBasedHelp":
    "Die native Tabposition 0 bezeichnet den ersten Tab. Die Bestätigung erfordert die vollständige angeforderte Reihenfolge und unveränderte Tabnamen.",
  "chat.jira.configuration.observedBoolean": "Unabhängig beobachtete Einstellung",
  "chat.jira.configuration.requestedBoolean":
    "Angeforderte Einstellung; aktueller Wert unbestätigt",
  "chat.jira.configuration.requestedFieldPresent":
    "Angefordertes Ziel: Feld auf dem ausgewählten Tab vorhanden.",
  "chat.jira.configuration.requestedDefaultFieldPresent":
    "Angefordertes Ziel: Feld zum von Jira gewählten Standardlayout hinzugefügt.",
  "chat.jira.configuration.requestedFieldAbsent":
    "Angefordertes Ziel: Feld auf dem ausgewählten Tab nicht vorhanden.",
  "chat.jira.configuration.defaultUnconfirmed":
    "Jira wählt den Standardbildschirm und Tab. Ihre Identitäten und das resultierende Layout bleiben auch nach Empfangsbestätigung unbestätigt. Den Schreibvorgang nicht automatisch wiederholen.",
  "chat.jira.configuration.boardDeleteUnconfirmed":
    "Angefordertes Ziel: Board nicht vorhanden. Die Löschung bleibt nach Empfangsbestätigung unbestätigt; eine 404 oder das Fehlen in sichtbaren Boards kann auch Zugriffsverlust bedeuten. Filter und Vorgangsdaten sind eigene Ressourcen.",
  "chat.jira.configuration.velocitySettingOnly":
    "Dies ist nur die Einstellung der verfeinerten Velocity; sie belegt weder Velocity-Messwerte noch Schätzeinheiten.",
  "chat.jira.configuration.displayOnly":
    "Bildschirm-Anzeigemetadaten belegen weder Pflichtfelder noch Bearbeitungsrechte oder tatsächlichen Vorgangszugriff.",
  "chat.jira.configuration.explicitAdmin":
    "Diese Bildschirmänderung erfordert eine ausdrückliche Jira-Administrationsfreigabe; der gewählte Modus erteilt sie nicht automatisch.",
  "chat.jira.configuration.addPositionUnspecified":
    "Das Hinzufügen verspricht keine Einfügeposition. Für die Platzierung ist eine getrennt geprüfte Verschiebung nötig.",
  "chat.jira.configuration.removeMembershipOnly":
    "Dies entfernt das Feld nur aus diesem Tab. Felddefinition und bestehende Vorgangswerte werden nicht gelöscht.",
  "atlassianConnectors.action.delete-component": "Jira-Komponente löschen",
  "atlassianConnectors.action.merge-version": "Jira-Versionen zusammenführen",
  "atlassianConnectors.action.move-version": "Jira-Version umordnen",
  "atlassianConnectors.action.remove-and-swap-version":
    "Jira-Version entfernen und Referenzen ersetzen",
  "atlassianConnectors.action.create-issue-link": "Jira-Vorgangsverknüpfung erstellen",
  "atlassianConnectors.action.delete-issue-link": "Jira-Vorgangsverknüpfung löschen",
  "atlassianConnectors.action.upsert-remote-link": "Jira-Remote-Link erstellen oder ersetzen",
  "atlassianConnectors.action.update-remote-link": "Jira-Remote-Link ersetzen",
  "atlassianConnectors.action.delete-remote-link": "Jira-Remote-Link löschen",
  "atlassianConnectors.action.delete-remote-link-by-global-id":
    "Jira-Remote-Link anhand globaler ID löschen",
  "chat.jira.structural.nativeNotProvided":
    "Native Metadaten nicht angegeben (null); dies ist weder leerer Text noch falsch.",
  "chat.jira.outcome.failure.localAuthority":
    "Die lokale Autorität erlaubt diese Jira-Anfrage nicht mehr. Vor einer erneuten Anfrage den ausgewählten Pod und die erlaubten Connector-Scopes prüfen.",
  "chat.jira.outcome.failure.cancelled":
    "Diese Jira-Anfrage wurde abgebrochen. Vor einer weiteren Anfrage den angezeigten Ausgang prüfen.",
  "chat.jira.outcome.failure.localHandler":
    "Keiko konnte diesen Jira-Lesevorgang wegen eines internen Handlerfehlers nicht abschließen. Vor einem neuen Lesevorgang das Activity Log prüfen.",
  "chat.jira.outcome.failure.readDeadline":
    "Dieser Jira-Lesevorgang hat sein lokales Zeitlimit erreicht und ist unvollständig. Einen weiteren Lesevorgang nur bei weiter bestehendem Bedarf starten.",
  "chat.jira.structural.clearReference": "Diese Referenz entfernen; kein Ersatzziel.",
  "chat.jira.structural.whitespaceText":
    "Genauer Text aus Leerraum (Steuerzeichen als Escape-Darstellung)",
  "chat.jira.structural.reviewedProject": "Geprüfte native Projekt-ID",
  "chat.jira.structural.reviewedComponent": "Geprüfte vollständige Metadaten der Quellkomponente",
  "chat.jira.structural.reviewedVersion": "Geprüfte vollständige Metadaten der Quellversion",
  "chat.jira.structural.reviewedReplacementComponent":
    "Geprüfte vollständige Metadaten der Ersatzkomponente",
  "chat.jira.structural.reviewedTargetVersion": "Geprüfte vollständige Metadaten der Zielversion",
  "chat.jira.structural.reviewedVersionOrder":
    "Geprüfte vollständige Versions-IDs in ihrer genauen Reihenfolge",
  "chat.jira.structural.reviewedReplacementVersions":
    "Geprüfte Ersatzversionen mit vollständigen Metadaten",
  "chat.jira.structural.replacementTarget": "Ersatzziel-ID",
  "chat.jira.structural.requestedPosition":
    "Angeforderte Position in der Versionsreihenfolge des Projekts",
  "chat.jira.structural.afterVersion": "Hinter dieser Versions-ID einordnen",
  "chat.jira.structural.fixVersionTarget": "Ersatz für Fix-Version-Referenzen",
  "chat.jira.structural.affectedVersionTarget": "Ersatz für Referenzen betroffener Versionen",
  "chat.jira.structural.customReplacements": "Ersetzungen in benutzerdefinierten Versionsfeldern",
  "chat.jira.structural.inwardIssue": "Geprüfter eingehender Vorgang (Quelle)",
  "chat.jira.structural.outwardIssue": "Geprüfter ausgehender Vorgang (Ziel)",
  "chat.jira.structural.reviewedLinkType": "Geprüfter Verknüpfungstyp mit Richtungsbezeichnungen",
  "chat.jira.structural.reviewedRemoteLink": "Geprüfter vollständiger bestehender Remote-Link-Wert",
  "chat.jira.structural.newRemoteLink": "Angeforderter vollständiger Remote-Link-Ersatzwert",
  "chat.jira.structural.reviewedLinkAbsent": "Geprüfte Abwesenheit dieser globalen ID am Vorgang",
  "chat.jira.structural.nativeName": "Nativer Name",
  "chat.jira.structural.nativeDescription": "Native Beschreibung",
  "chat.jira.structural.deleted": "Gelöscht-Flag",
  "chat.jira.structural.customFieldId": "ID des benutzerdefinierten Feldes",
  "chat.jira.structural.first": "An erster Stelle (nativ First)",
  "chat.jira.structural.last": "An letzter Stelle (nativ Last)",
  "chat.jira.structural.earlier": "Eine Position früher (nativ Earlier)",
  "chat.jira.structural.later": "Eine Position später (nativ Later)",
  "chat.jira.structural.noReplacementVersions": "Es sind keine Ersatzversionen ausgewählt.",
  "chat.jira.structural.clearAllCustomReferences":
    "Die leere Ersatzliste entfernt diese Version aus ALLEN benutzerdefinierten Versionsfeldern.",
  "chat.jira.structural.noAtomicSnapshot":
    "Jira bindet den Schreibvorgang nicht atomar an diese geprüften Werte. Geänderte Nachweise verweigern vor dem Senden; unsichere Wirkungen nach dem Senden werden nie wiederholt.",
  "chat.jira.releaseLifecycle.referencesUnconfirmed":
    "Die vollständige Wirkung auf Vorgangsreferenzen bleibt unbestätigt. Auch eine angenommene Anfrage und die Abwesenheit der Quelle belegen nicht, dass jede betroffene Referenz ersetzt oder entfernt wurde.",
  "chat.jira.releaseLifecycle.orderConfirmed":
    "Die vollständige angeforderte Versionsreihenfolge und unveränderte Metadaten wurden unabhängig bestätigt.",
  "chat.jira.releaseLifecycle.orderOnly":
    "Dies ändert nur die Versionsreihenfolge im selben Projekt; Vorgänge werden nicht verschoben und Versionen nicht umbenannt.",
  "chat.jira.releaseLifecycle.knownTargets":
    "Bekannte Quell- und Ersatz-IDs kennzeichnen die Anfrage; sie belegen für sich keine Wirkung.",
  "chat.jira.releaseLifecycle.replacementComponent": "ID der Ersatzkomponente",
  "chat.jira.releaseLifecycle.targetVersion": "Zielversions-ID",
  "chat.jira.releaseLifecycle.replacementVersions": "Ersatzversions-IDs",
  "chat.jira.releaseLifecycle.replacementCount": "Anzahl ausgewählter Ersatzversionen",
  "chat.jira.linkMutation.url": "Remote-Ziel-URL (nur Text)",
  "chat.jira.linkMutation.title": "Remote-Link-Titel",
  "chat.jira.linkMutation.summary": "Remote-Link-Zusammenfassung",
  "chat.jira.linkMutation.iconUrl": "Symbol-URL (nur Text)",
  "chat.jira.linkMutation.iconTitle": "Symboltitel",
  "chat.jira.linkMutation.resolved": "Erledigt-Flag",
  "chat.jira.linkMutation.statusIconUrl": "Statussymbol-URL (nur Text)",
  "chat.jira.linkMutation.statusIconTitle": "Statussymboltitel",
  "chat.jira.linkMutation.statusIconLink": "Statussymbol-Ziel (nur Text)",
  "chat.jira.linkMutation.linkedIssueId": "Native ID des verknüpften Vorgangs",
  "chat.jira.linkMutation.knownTargets":
    "Bekannte Vorgangs- und Link-IDs bewahren den Anfragekontext. Das angeforderte Vorhandensein belegt keine aktuelle Zugehörigkeit.",
  "chat.jira.linkMutation.requestedAbsent": "Angeforderter Verknüpfungszustand: nicht vorhanden",
  "chat.jira.linkMutation.requestedPresent": "Angeforderter Verknüpfungszustand: vorhanden",
  "chat.jira.linkMutation.snapshotAvailable":
    "Es folgt der vollständige native Remote-Link-Prüfstand. Nullable-Felder werden ausdrücklich angezeigt.",
  "chat.jira.linkMutation.snapshotUnavailable":
    "Ein vollständiger nativer Remote-Link-Prüfstand ist nicht verfügbar. Fehlende Werte dürfen vor Ersetzung oder Löschung nicht geraten werden.",
  "chat.jira.linkMutation.urlsMetadata":
    "Keiko zeigt diese URLs als Prüfdialogtext an und öffnet oder lädt sie nicht. Jira kann Symbol-URLs im Browser jeder betrachtenden Person laden und dabei deren Netzwerkadresse an diesen Server übertragen.",
  "chat.jira.linkMutation.upsertHelp":
    "Jira POST erstellt oder ersetzt den Link mit dieser globalen ID. Dies ist keine bedingungslose Erstellung; geprüft wird entweder die genaue Abwesenheit oder der vollständige bestehende Wert.",
  "chat.jira.linkMutation.fullReplacement":
    "Die Remote-Link-Ersetzung umfasst jedes unterstützte Feld. Explizites null bedeutet, dass das angeforderte Feld keinen Wert hat; das Weglassen früherer Metadaten darf sie niemals stillschweigend erhalten.",
  "chat.jira.linkMutation.requestedNull": "Angeforderter Feldwert: nicht vorhanden (null).",
  "chat.jira.linkMutation.directionHelp":
    "Der eingehende Vorgang ist die Quelle und der ausgehende Vorgang das Ziel. Beide nativen Richtungsbezeichnungen werden geprüft; kein zusätzlicher Kommentar oder gegenseitiger Remote-Link-Schreibvorgang wird ergänzt.",
  "atlassianConnectors.action.jira.anonymization-validation":
    "Jira-Anonymisierungsvalidierung lesen",
  "atlassianConnectors.action.jira.anonymization-rerun-validation":
    "Validierung einer Jira-Anonymisierungswiederholung lesen",
  "atlassianConnectors.action.jira.anonymization-progress": "Jira-Anonymisierungsfortschritt lesen",
  "atlassianConnectors.action.jira.current-session": "Aktuelle Jira-Sitzung lesen",
  "atlassianConnectors.action.jira.search-post": "Jira-Vorgänge suchen",
  "atlassianConnectors.action.jira.worklogs-by-id": "Ausgewählte Jira-Arbeitsprotokolle lesen",
  "chat.jira.identity.validationOnly":
    "Dies ist eine native Validierungsbeobachtung. Es wurde keine Anonymisierung gestartet und keine Identität geändert.",
  "chat.jira.identity.rerunValidationOnly":
    "Es wurde nur die Wiederholbarkeit geprüft. Kein vorhandener Auftrag wurde fortgesetzt oder wiederholt.",
  "chat.jira.identity.validationTrue":
    "Natives Validierungserfolgsflag: wahr. Damit ist keine abgeschlossene Anonymisierung bestätigt.",
  "chat.jira.identity.validationFalse":
    "Natives Validierungserfolgsflag: falsch. Die gemeldeten Fehler und Warnungen prüfen.",
  "chat.jira.identity.validationUnknown":
    "Das native Validierungserfolgsflag wurde nicht angegeben.",
  "chat.jira.identity.deletedTrue": "Natives Konto-gelöscht-Flag: wahr",
  "chat.jira.identity.deletedFalse": "Natives Konto-gelöscht-Flag: falsch",
  "chat.jira.identity.deletedUnknown": "Natives Konto-gelöscht-Flag: unbekannt",
  "chat.jira.identity.businessFailedTrue":
    "Natives Geschäftslogik-Validierung-fehlgeschlagen-Flag: wahr",
  "chat.jira.identity.businessFailedFalse":
    "Natives Geschäftslogik-Validierung-fehlgeschlagen-Flag: falsch",
  "chat.jira.identity.businessFailedUnknown":
    "Natives Geschäftslogik-Validierung-fehlgeschlagen-Flag: unbekannt",
  "chat.jira.identity.rerunTrue": "Natives Wiederholungsflag: wahr",
  "chat.jira.identity.rerunFalse": "Natives Wiederholungsflag: falsch",
  "chat.jira.identity.rerunUnknown": "Natives Wiederholungsflag: unbekannt",
  "chat.jira.identity.operations": "Beobachtete native Operationen",
  "chat.jira.identity.operationCount": "Zurückgegebene native Operationsnamen",
  "chat.jira.identity.operationsUnknown": "Die native Operationsliste wurde nicht angegeben.",
  "chat.jira.identity.errorGroups": "Zurückgegebene native Fehlergruppen",
  "chat.jira.identity.warningGroups": "Zurückgegebene native Warngruppen",
  "chat.jira.identity.errorsUnknown":
    "Die native Fehlersammlung wurde nicht angegeben; Fehlerfreiheit ist damit nicht belegt.",
  "chat.jira.identity.warningsUnknown":
    "Die native Warnungssammlung wurde nicht angegeben; Warnungsfreiheit ist damit nicht belegt.",
  "chat.jira.identity.nativeError": "Nativer Fehler",
  "chat.jira.identity.nativeWarning": "Native Warnung",
  "chat.jira.identity.displayName": "Beobachteter Anzeigename",
  "chat.jira.identity.blankUsername":
    "Der native Benutzername ist leer oder besteht nur aus Leerraum.",
  "chat.jira.identity.blankDisplayName":
    "Der native Anzeigename ist leer oder besteht nur aus Leerraum.",
  "chat.jira.identity.progressOnly":
    "Eine native Fortschrittsbeobachtung; kein Auftrag wurde gestartet, fortgesetzt, entsperrt oder automatisch wiederholt abgefragt.",
  "chat.jira.identity.progressUnitsUnknown":
    "Die native Fortschrittseinheit wurde nicht bestimmt. Der Wert wird nicht als Prozentzahl dargestellt.",
  "chat.jira.identity.completionCaveat":
    "COMPLETED allein belegt keine fehlerfreie Anonymisierung; native Fehler und Warnungen bleiben relevant.",
  "chat.jira.identity.requestedTaskOnly":
    "Die Aufgaben-ID ist der angeforderte Selektor. Die native Antwort enthält keine unabhängige Aufgaben-ID zur Gegenprüfung.",
  "chat.jira.identity.emptySubtask": "Der native Teilaufgabentext ist ausdrücklich leer.",
  "chat.jira.identity.sessionOnly":
    "Sitzungsinformationen für den gebundenen aktuellen Jira-Benutzer. Dadurch entstehen weder eine neue Anmeldung noch erneuerte Zugangsdaten oder Berechtigungen.",
  "chat.jira.identity.failedLoginCount": "Beobachtete fehlgeschlagene Anmeldungen",
  "chat.jira.identity.loginCount": "Beobachtete Anmeldungen",
  "chat.jira.identity.failedLoginCountUnknown":
    "Die Anzahl fehlgeschlagener Anmeldungen wurde nicht angegeben.",
  "chat.jira.identity.loginCountUnknown": "Die Anzahl der Anmeldungen wurde nicht angegeben.",
  "chat.jira.identity.lastFailedLoginTime":
    "Nativer Zeitpunkt der letzten fehlgeschlagenen Anmeldung",
  "chat.jira.identity.previousLoginTime": "Nativer Zeitpunkt der vorherigen Anmeldung",
  "chat.jira.selectedWorklogs.scope":
    "Dieses Ergebnis umfasst nur ausdrücklich angeforderte Arbeitsprotokoll-IDs, die Jira unter der Sichtbarkeit des aktuellen Benutzers zurückgegeben hat. Es ist kein vollständiges Arbeitsprotokoll-Inventar.",
  "chat.jira.selectedWorklogs.unreturnedMeaning":
    "Nicht zurückgegebene IDs können fehlen oder unzugänglich sein. Dies belegt weder Löschung noch Abwesenheit.",
  "chat.jira.selectedWorklogs.requestedCount": "Angeforderte Arbeitsprotokoll-IDs",
  "chat.jira.selectedWorklogs.returnedCount": "Zurückgegebene angeforderte Arbeitsprotokolle",
  "chat.jira.selectedWorklogs.unreturnedIds":
    "Nicht zurückgegebene angeforderte Arbeitsprotokoll-IDs",
  "chat.jira.selectedWorklogs.unreturnedCount": "Anzahl nicht zurückgegebener angeforderter IDs",
  "chat.jira.selectedWorklogs.requestedUnknown":
    "Die Anzahl angeforderter Arbeitsprotokolle wurde nicht angegeben.",
  "chat.jira.selectedWorklogs.returnedUnknown":
    "Die Anzahl zurückgegebener Arbeitsprotokolle wurde nicht angegeben.",
  "chat.jira.selectedWorklogs.unreturnedUnknown":
    "Die Liste nicht zurückgegebener angeforderter IDs wurde nicht angegeben.",
  "chat.jira.selectedWorklogs.itemsUnknown":
    "Die Sammlung ausgewählter Arbeitsprotokolle wurde nicht angegeben.",
  // File preview is loaded with the Files and Editor window bodies.
  "filePreview.showSource": "Quellenvorschau anzeigen",
  "filePreview.linesAdded": "{count} Zeilen hinzugefügt.",
  "filePreview.revealedLine": "Quellenzeile {line}.",
  "filePreview.revealedPartialRange":
    "Quellenzeilen {start}–{end} angezeigt. Weitere referenzierte Zeilen liegen außerhalb dieses Ausschnitts.",
  "filePreview.revealedRange": "Quellenzeilen {start}–{end}.",
  "filePreview.revealOutsideContent":
    "Die referenzierte Zeile {line} liegt außerhalb dieser Datei ({count} Zeilen).",
  "filePreview.deniedMessage":
    "Diese Datei ist aus Sicherheitsgründen von der Leseoberfläche ausgeschlossen (entspricht einem Sperrmuster wie .env, *.pem, node_modules, .git, …).",
  "filePreview.searchableDocument":
    "Ist der Ordner dieser {format}-Datei mit einem Chat verbunden, kann Keiko ihren Text lesen und durchsuchen. Verschlüsselte Dokumente und gescannte Seiten ohne Textebene lassen sich nicht lesen. Für dieses Format ist hier keine Inline-Vorschau verfügbar.",
  "filePreview.error.loadFailed": "Die Datei konnte nicht geladen werden. Versuche es erneut.",
  "filePreview.error.unreadable": "Diese Datei kann nicht gelesen werden.",
  "filePreview.binary.tooLarge": "Vorschau deaktiviert, da diese Datei {maxBytes} überschreitet.",
  "filePreview.binary.unsupported":
    "Keiko kann diese Datei weder als UTF-8-Text öffnen noch als Bild anzeigen. Wenn sie Text enthält, speichere eine Kopie als UTF-8 und öffne die Kopie.",
  "filePreview.metadata.type": "Typ",
  "filePreview.metadata.size": "Größe",
  "filePreview.metadata.modified": "Geändert",
  "filePreview.metadata.extension": "Erweiterung",
  "filePreview.metadata.extensionNone": "keine",
  "filePreview.backToFiles": "Zurück zu den Dateien",
  "filePreview.copyFileName": "Dateiname kopieren",
  "filePreview.copyFilePath": "Dateipfad kopieren",
  "filePreview.copyStatus.nameCopied": "Dateiname kopiert",
  "filePreview.copyStatus.pathCopied": "Dateipfad kopiert",
  "filePreview.copyStatus.clipboardFailed": "Zugriff auf die Zwischenablage fehlgeschlagen.",
  "filePreview.refresh": "Vorschau aktualisieren",
  "filePreview.refreshing": "Vorschau wird aktualisiert",
  "filePreview.refreshStatus.refreshing": "Wird aktualisiert …",
  "filePreview.refreshStatus.reloaded": "Neu geladen",
  "filePreview.refreshStatus.failed": "Aktualisierung fehlgeschlagen",
  "filePreview.openInEditor": "Im Editor öffnen",
  "filePreview.editorOpenRefused": "Der Editor konnte diese Datei nicht öffnen.",
  "filePreview.closePreview": "Vorschau schließen",
  "filePreview.loadingState": "Vorschau wird geladen…",
  "filePreview.retry": "Erneut versuchen",
  "filePreview.truncatedBanner":
    "Vorschau bei {maxBytes} abgeschnitten. Größere Dateien können hier nicht vollständig angezeigt werden.",
  "filePreview.syntaxHighlightDisabled": "Syntaxhervorhebung für große Vorschauen deaktiviert.",
  "filePreview.previewRegionLabel": "Dateivorschau: {name}",
  "filePreview.showMoreLines": "{count} weitere Zeilen anzeigen",
  "filePreview.showPreviousLines": "{count} vorherige Zeilen anzeigen",
  "filePreview.readOnlyBanner":
    "Schreibgeschützte Quellenvorschau. Diese Datei kann hier nicht bearbeitet werden.",
  "filePreview.hiddenFile": "Verborgene Datei",
  "filePreview.previewUnavailable": "Vorschau nicht verfügbar",
  "filePreview.headerLoading": "Vorschau wird geladen",
  "filePreview.headerWaiting": "Vorschau wartet",
  "filePreview.lang.denied": "verweigert",
  "filePreview.lang.error": "fehler",
  "filePreview.lang.loading": "lädt",
  "filePreview.lang.waiting": "wartet",
  "filePreview.lang.text": "text",
  "filePreview.lang.binary": "binär",
  "atlassianConnectors.live.rename": "Pod umbenennen",
  "atlassianConnectors.live.renameTitle": "Jira Pod umbenennen",
  "atlassianConnectors.live.rotateTitle": "Jira-Token ersetzen",
  "atlassianConnectors.live.replaceToken": "Token ersetzen",
  "atlassianConnectors.live.newToken": "Neues Zugriffstoken",
  "atlassianConnectors.live.saveName": "Namen speichern",
  "atlassianConnectors.live.saveToken": "Token speichern",
  "atlassianConnectors.live.saving": "Änderungen werden gespeichert…",
  "atlassianConnectors.live.rotateHint":
    "Der Pod und seine Chat-Verbindungen bleiben erhalten. Der Tokenwechsel stoppt den aktuellen Zugriff und ausstehende Aktionen; Keiko prüft das neue Token sofort.",
  "atlassianConnectors.live.operationFailed":
    "Die Aktion konnte nicht bestätigt werden. Aktualisiere den Pod-Status, bevor du weitere Änderungen vornimmst.",
  "atlassianConnectors.live.refresh": "Status aktualisieren",
  "atlassianConnectors.live.more": "Weitere Aktionen: {name}",
  "atlassianConnectors.live.state.unknown": "Status unbekannt",
  "atlassianConnectors.live.state.renewAccess": "Zugriff erneuern",
  "atlassianConnectors.live.state.ready": "Bereit",
  "atlassianConnectors.live.refreshRequired":
    "Aktualisiere den Status, bevor du diesen Pod verwendest.",
  "atlassianConnectors.live.verifyRequired":
    "Prüfe die Verbindung, bevor du diesen Pod verwendest.",
  "atlassianConnectors.live.tlsFailed.wayOut":
    "Bis zur erfolgreichen Prüfung bleibt der Pod gespeichert, ist aber nicht nutzbar; du kannst ihn auch entfernen.",
  "atlassianConnectors.live.remove": "Pod entfernen",
  "atlassianConnectors.live.keep": "Pod behalten",
  "atlassianConnectors.live.removeConfirm":
    "Diesen Jira Pod und sein Token entfernen? Verbundene Chats werden getrennt.",
  "atlassianConnectors.live.patHint":
    "Erstelle ein persönliches Zugriffstoken in deinem Jira-Profil. Es wird nie wieder angezeigt.",
  "atlassianConnectors.live.displayNamePlaceholder": "z. B. Jira Data Center",
  "atlassianConnectors.live.baseUrlPlaceholder": "https://jira.example.com",

  "chat.jira.writeApproval.unavailable": "Aktionsfreigabe derzeit nicht verfügbar",
  "chat.jira.writeApproval.title": "Jira-Aktion prüfen",
  "chat.jira.writeApproval.pending": "Deine Entscheidung steht aus",
  "chat.git.write.confirm": "Git-Änderung bestätigen",
  "chat.git.write.git.stage": "Änderungen vormerken",
  "chat.git.write.git.unstage": "Vorgemerkte Änderungen zurücknehmen",
  "chat.git.write.git.commit": "Vorgemerkte Änderungen committen",
  "chat.git.write.git.branch-create": "Branch anlegen und wechseln",
  "chat.git.write.git.branch-switch": "Branch wechseln",
  "chat.git.write.git.fetch": "Vom Remote abrufen",
  "chat.git.write.git.pull": "Vom Remote übernehmen",
  "chat.git.write.git.pr-checkout": "Pull Request auschecken",
  "chat.git.write.git.push": "Zum Remote pushen",
  "chat.git.write.git.init": "Git-Repository anlegen",
  "chat.git.write.files": "Dateien ({count})",
  "chat.git.write.fileList": "Dateien dieser Änderung",
  "chat.git.write.changeTotals": "{kept} neu oder geändert, {deleted} gelöscht",
  "chat.git.write.change.added": "neu",
  "chat.git.write.change.modified": "geändert",
  "chat.git.write.change.deleted": "gelöscht",
  "chat.git.write.previewLimit": "Nur die ersten {shown} von {total} Dateien werden angezeigt.",
  "chat.git.write.branch": "Branch",
  "chat.git.write.remote": "Remote",
  "chat.git.write.upstream": "Upstream-Branch",
  "chat.git.write.destination": "Ziel",
  "chat.git.write.revision": "Commit",
  "chat.git.write.startPoint": "Beginnt bei",
  "chat.git.write.strategy": "Zusammenführung",
  "chat.git.write.strategy.rebase": "Rebase auf den Remote-Branch",
  "chat.git.write.strategy.merge": "Remote-Branch mergen",
  "chat.git.write.pullRequest": "Pull Request",
  "chat.git.write.message": "Commit-Nachricht",
  "chat.git.approval.expiredHint":
    "Die Freigabe ist abgelaufen, bevor jemand entschieden hat. Im Repository wurde nichts geändert. Erneut fragen und freigeben, solange die Karte offen ist.",
  "chat.git.approval.revokedHint":
    "Die Freigabe wurde widerrufen. Im Repository wurde nichts geändert. Erneut fragen und freigeben, wenn die Änderung weiter gewünscht ist.",
  "chat.git.approval.outcomeUnknownHint":
    "Diese Karte kann nicht zeigen, ob die Änderung ausgeführt wurde. Das Ergebnis der Änderung zeigt den Ausgang; fehlt es, nach dem Git-Status fragen.",
  "chat.git.write.tool": "Git-Änderung",
  "chat.git.read.tool": "Git-Abfrage",
  "chat.git.details": "Git-Ergebnis ansehen",
  "chat.git.state.done": "Erledigt",
  "chat.git.state.notChanged": "Nichts geändert",
  "chat.git.state.notApproved": "Nicht freigegeben, nichts geändert",
  "chat.git.state.failed": "Konnte nicht abgeschlossen werden",
  "chat.git.outcome.files": "Dateien",
  "chat.git.outcome.upToDate": "Bereits auf dem neuesten Stand.",
  "chat.git.reason.protectedBranch":
    "Dieser Branch ist geschützt. Zuerst einen eigenen Branch für die Änderung anlegen.",
  "chat.git.reason.nothingStaged": "Nichts ist vorgemerkt, also gibt es nichts zu committen.",
  "chat.git.reason.noChangesToStage": "Es gibt keine Änderungen zum Vormerken.",
  "chat.git.reason.nothingToUnstage": "Es ist nichts vorgemerkt, das zurückgenommen werden kann.",
  "chat.git.reason.someUnchanged": "Einige dieser Dateien haben keine Änderungen zum Vormerken.",
  "chat.git.reason.someNotStaged": "Einige dieser Dateien sind nicht vorgemerkt.",
  "chat.git.reason.takesUnnamed":
    "Git würde weitere vorgemerkte Änderungen mit zurücknehmen, die du nicht genannt hast.",
  "chat.git.reason.pathNotFound": "Es gibt keine Datei und keinen Ordner mit diesem Namen.",
  "chat.git.reason.messagePolicy":
    "Die Commit-Nachricht erfüllt die Commit-Regeln dieses Repositorys nicht.",
  "chat.git.reason.conflictMarkers": "Vorgemerkte Dateien enthalten noch Konfliktmarkierungen.",
  "chat.git.reason.branchExists": "Ein Branch mit diesem Namen existiert bereits.",
  "chat.git.reason.branchCreatedNotSwitched":
    "Der Branch wurde angelegt, aber Keiko konnte nicht zu ihm wechseln.",
  "chat.git.reason.branchMissing": "Es gibt keinen Branch mit diesem Namen.",
  "chat.git.reason.noCommitYet": "Das Repository hat noch keinen Commit.",
  "chat.git.reason.noBranch": "Es ist kein Branch ausgecheckt.",
  "chat.git.reason.noRemote":
    "Dafür ist kein Remote verfügbar. Gibt es mehrere, das gewünschte nennen.",
  "chat.git.reason.noUpstream": "Dieser Branch folgt noch keinem Remote-Branch.",
  "chat.git.reason.nothingToPush": "Es gibt nichts Neues zu pushen.",
  "chat.git.reason.sendingSwitchedOff":
    "Die Administration hat das Pushen in Keiko abgeschaltet und kann es wieder erlauben.",
  "chat.git.reason.uncommittedChanges":
    "Es gibt Änderungen, die noch nicht committet sind. Diese zuerst committen.",
  "chat.git.reason.pullFirst":
    "Der Remote-Branch hat Commits, die dieser Branch noch nicht hat. Diese zuerst übernehmen.",
  "chat.git.reason.permissionDenied": "Das Remote erlaubt diesem Konto nicht, hierhin zu pushen.",
  "chat.git.reason.diverged":
    "Dieser Branch und der Remote-Branch haben sich beide geändert. Keiko übernimmt nur Änderungen, die sich sauber anwenden lassen.",
  "chat.git.reason.branchChanged":
    "Der Branch hat sich geändert oder ein anderer Git-Vorgang lief in diesem Repository, während Keiko gearbeitet hat. Erneut fragen.",
  "chat.git.reason.switchOverwrite":
    "Ein Branchwechsel würde lokale Änderungen oder unversionierte Dateien überschreiben. Committe deine Änderungen oder verschiebe die betroffenen Dateien aus dem Repository. Versuche es dann erneut.",
  "chat.git.reason.gitRefused":
    "Git konnte diese Änderung nicht abschließen. Den Status des Repositorys prüfen.",
  "chat.git.reason.mergeInProgress":
    "Ein Merge wartet in diesem Repository auf seinen Abschluss. Schließe ihn in einem Terminal ab oder brich ihn dort ab. Keiko committet erst danach. Es wurde nichts geändert.",
  "chat.git.reason.rebaseInProgress":
    "Ein Rebase wartet in diesem Repository auf seinen Abschluss. Schließe ihn in einem Terminal ab oder brich ihn dort ab. Keiko committet erst danach. Es wurde nichts geändert.",
  "chat.git.reason.cherryPickInProgress":
    "Ein Cherry-Pick wartet in diesem Repository auf seinen Abschluss. Schließe ihn in einem Terminal ab oder brich ihn dort ab. Keiko committet erst danach. Es wurde nichts geändert.",
  "chat.git.reason.revertInProgress":
    "Ein Revert wartet in diesem Repository auf seinen Abschluss. Schließe ihn in einem Terminal ab oder brich ihn dort ab. Keiko committet erst danach. Es wurde nichts geändert.",
  "chat.git.reason.startPointNotFound":
    "Der Startpunkt ist kein Branch und kein Commit dieses Repositorys. Es wurde nichts geändert.",
  "chat.git.reason.pullConflicts":
    "Das Übernehmen würde mit deinen lokalen Commits kollidieren, daher hat Keiko es rückgängig gemacht. Es wurde nichts geändert. Die Antwort nennt die Konfliktdateien.",
  "chat.git.reason.pullAbortFailed":
    "Das Übernehmen ist an einem Konflikt gestoppt, und Keiko konnte es nicht vollständig rückgängig machen. Den Git-Status prüfen, bevor es weitergeht.",
  "chat.git.reason.ignoredFileOverwrite":
    "Eine von Git ignorierte Datei, etwa eine lokale Einstellungsdatei, würde überschrieben. Verschiebe oder entferne sie zuerst. Es wurde nichts geändert.",
  "chat.git.reason.upstreamBranchMissing":
    "Das Remote hat den Branch nicht mehr, dem dieser folgt, oft weil er gemergt und gelöscht wurde. Wechsle zu einem anderen Branch oder setze einen neuen Upstream. Es wurde nichts geändert.",
  "chat.git.reason.pullRequestNotFound":
    "Auf dem Remote gibt es keinen Pull Request mit dieser Nummer. Es wurde nichts geändert.",
  "chat.git.reason.operationInProgress":
    "In diesem Repository läuft noch ein Merge, Cherry-Pick oder Revert.",
  "chat.git.reason.repositoryNotFound":
    "Unter dieser Adresse gibt es kein Repository, oder das Konto sieht es nicht. Die Adresse prüfen.",
  "chat.git.reason.signIn": "Das Remote hat die Anmeldung nicht angenommen.",
  "chat.git.reason.githubConnection":
    "Dieses Remote braucht eine GitHub-Verbindung. GitHub in den Knowledge Pods verbinden.",
  "chat.git.reason.hostKey": "Keiko vertraut dem Host-Schlüssel dieses Remotes nicht.",
  "chat.git.reason.certificate":
    "Dieser Computer vertraut dem Zertifikat des Remote-Servers nicht. Prüft die Firma den Netzwerkverkehr, muss dieser Computer ihrem Zertifikat vertrauen (im Zertifikatsspeicher des Systems oder in den Einstellungen von Git).",
  "chat.git.reason.remoteUnreachable": "Das Remote war nicht erreichbar.",
  "chat.git.reason.transportUnusable":
    "Git konnte die Proxy- oder Zertifikatseinstellungen nicht verwenden. Es wurde nichts gesendet.",
  "chat.git.reason.signInWaiting":
    "Git hat noch auf deine Anmeldung gewartet, deshalb hat Keiko den Push beendet. Bestätige ein offenes Systemfenster oder verbinde bei einem GitHub-Server diesen in Keiko und versuche es erneut.",
  "chat.git.reason.noAnswer":
    "Die Antwort des Servers fehlt. Die Commits sind vielleicht schon dort. Rufe den Stand ab, bevor du erneut pushst.",
  "chat.git.reason.timedOut": "Git hat zu lange gebraucht, deshalb hat Keiko abgebrochen.",
  "chat.git.reason.checkoutTimedOut":
    "Der Checkout hat zu lange gebraucht, deshalb hat Keiko ihn abgebrochen. Einige Dateien des Pull Requests können schon geschrieben sein. Prüfe den Git-Status, bevor du es erneut versuchst.",
  "chat.git.reason.changedSinceReview":
    "Das Repository hat sich geändert, nachdem die Karte angezeigt wurde. Erneut fragen, um den aktuellen Stand zu sehen.",
  "chat.git.reason.alreadyInitialized": "Dieser Ordner ist bereits ein Git-Repository.",
  "chat.git.reason.tooMuchChanged": "Es hat sich zu viel geändert, um es zur Prüfung anzuzeigen.",
  "chat.git.reason.unrepresentablePath":
    "Dieses Repository enthält einen Dateinamen, den Keiko nicht zur Prüfung anzeigen kann.",
  "chat.git.reason.destinationTooLong":
    "Die Push-Adresse ist zu lang, um sie zur Prüfung anzuzeigen.",
  "chat.git.reason.destinationAmbiguous":
    "Die Push-Adresse lässt sich nicht eindeutig zur Prüfung anzeigen.",
  "chat.git.reason.protectedPathsStaged":
    "Einige vorgemerkte Dateien lassen sich nicht zur Prüfung anzeigen.",
  "chat.git.reason.unresolvedConflicts": "Einige Dateien haben noch ungelöste Konflikte.",
  "chat.git.reason.intentToAdd":
    "Einige Dateien sind nur zum Hinzufügen markiert. Diese zuerst vormerken.",
  "chat.git.reason.repositoryUnavailable":
    "Der verbundene Ordner ist nicht als Repository verfügbar.",
  "chat.git.reason.notAllowed": "Dieser Chat darf diese Änderung gerade nicht vornehmen.",
  "chat.git.reason.readNotAllowed": "Dieser Chat darf dieses Repository gerade nicht lesen.",
  "chat.git.reason.baseBranchMissing": "Der Ausgangs-Branch existiert nicht.",
  "chat.git.reason.signatureFailed":
    "Git konnte den Commit nicht signieren. Die Einrichtung der Signatur prüfen.",
  "chat.git.reason.remoteRejected": "Das Remote hat diese Änderung abgelehnt.",
  "chat.git.reason.gitMissing": "Git ist auf diesem Computer nicht verfügbar.",
  "chat.git.reason.unsafeRepository":
    "Git arbeitet nicht in diesem Ordner, weil er einem anderen Benutzer gehört.",
  "chat.git.reason.turnStopped":
    "Die Antwort wurde angehalten, bevor Git diese Änderung vorgenommen hat.",
  "chat.git.reason.invalidRequest":
    "Die angeforderte Änderung war unvollständig. Nichts wurde geändert.",
  "chat.git.reason.invalidView":
    "Die angeforderte Git-Ansicht war unvollständig. Nichts wurde gelesen.",
  "chat.git.reason.pathDenied": "Keiko darf diese Datei nicht lesen.",
  "chat.git.reason.tooLarge":
    "Das Ergebnis war zu groß. Nach einer engeren Ansicht fragen, etwa nach einer Datei.",
  "chat.git.reason.policy":
    "Die Auslieferungsregeln dieses Repositorys erlauben diese Änderung nicht.",
  "chat.git.reason.newApproval":
    "Diese Änderung braucht eine neue Freigabe. Erneut fragen, um sie freizugeben.",
  "chat.git.reason.notRun": "Git hat diese Änderung nicht vorgenommen.",
  "chat.git.reason.answerCutOff":
    "Die Antwort von Git wurde abgeschnitten. Nach dem Git-Status fragen.",
  "chat.git.reason.other":
    "Keiko kann nicht sagen, ob Git diese Änderung vorgenommen hat. Nach dem Git-Status fragen.",
  "chat.git.reason.destinationNotAllowed":
    "Keiko pusht nicht an diese Adresse. Login oder Passwort aus der Remote-Adresse entfernen oder eine Adresse verwenden, deren Host Keiko prüfen kann.",
  "chat.git.reason.readFailed": "Das Repository konnte gerade nicht gelesen werden.",
  "chat.processing.gitStatus": "Git-Status prüfen",
  "chat.processing.gitSummary": "Branch-Überblick lesen",
  "chat.processing.gitBranches": "Branches auflisten",
  "chat.processing.gitRemotes": "Remotes auflisten",
  "chat.processing.gitHistory": "Verlauf lesen",
  "chat.processing.gitDiff": "Änderungen vergleichen",
  "chat.processing.gitBlame": "Zeilenherkunft lesen",
  "chat.jira.writeApproval.approved": "Für diese Aktion genehmigt",
  "chat.jira.writeApproval.claimed": "Freigabe für diese Aktion verwendet",
  "chat.jira.writeApproval.rejected": "Aktion abgelehnt",
  "chat.jira.writeApproval.expired": "Aktionsfreigabe abgelaufen",
  "chat.jira.writeApproval.revoked": "Aktionsfreigabe widerrufen",
  "chat.jira.writeApproval.expiredHint":
    "Die Freigabe ist abgelaufen, bevor jemand entschieden hat, deshalb wurde in Jira nichts geändert. Frage erneut an und gib die Freigabe frei, solange die Karte offen ist.",
  "chat.jira.writeApproval.revokedHint":
    "Die Freigabe wurde widerrufen, deshalb wurde in Jira nichts geändert. Frage erneut an, wenn du die Änderung noch willst, und gib sie dann frei.",
  "chat.jira.writeApproval.outcomeUnknownHint":
    "Diese Karte kann nicht zeigen, ob die Aktion ausgeführt wurde. Das Ergebnis zeigt den Ausgang; gibt es keines, prüfe den Vorgang in Jira.",
  "chat.jira.writeApproval.sentBefore.title": "Früherer Versuch unbestätigt",
  "chat.jira.writeApproval.sentBefore.body":
    "Jira hat eine frühere Änderung dieser Art nicht bestätigt, sie kann also schon da sein. Prüfe das in Jira, bevor du freigibst.",
  "chat.jira.writeApproval.preview": "Details der vorgeschlagenen Aktion",
  "chat.jira.writeApproval.working": "Aktion wird geprüft…",
  "chat.jira.writeApproval.failed":
    "Der aktuelle Aktionsstatus konnte nicht bestätigt werden. Aktualisiere ihn, bevor du entscheidest.",
  "chat.jira.writeApproval.allow": "Diese Aktion genehmigen",
  "chat.jira.writeApproval.deny": "Diese Aktion ablehnen",
  "chat.jira.writeApproval.refresh": "Aktionsstatus aktualisieren",
  "chat.jira.draft.operation": "Jira-Vorgänge anlegen",
  "chat.jira.attach.operation": "Datei an Jira-Vorgang anhängen",
  "chat.jira.link.operation": "Jira-Vorgänge verknüpfen",
  "chat.jira.draft.legend": "Anzulegende Vorgänge ({selected} von {total} ausgewählt)",
  "chat.jira.draft.dependent": "Ausgelassen, weil ein Vorgang, von dem er abhängt, ausgelassen ist",
  "chat.jira.draft.parent": "Übergeordnet ({fieldId}): {target}",
  "chat.jira.draft.target": "Projekt {projectId} · Vorgangstyp {issueTypeId}",
  "chat.jira.draft.linkOutward": "{type} → {target}",
  "chat.jira.draft.linkInward": "{target} → {type} diesen Vorgang",
  "chat.jira.draft.showMore": "Mehr anzeigen",
  "chat.jira.draft.showLess": "Weniger anzeigen",
  "chat.jira.draft.empty": "(leer)",
  "chat.jira.draft.cleared": "Geleert",
  "chat.jira.draft.distinctFrom":
    "Wird trotzdem als eigene Arbeit neben {issues} angelegt (gleiche Überschrift).",
  "chat.jira.draft.requirements": "Anforderungen: {ids}",
  "chat.jira.draft.requirementsMissing":
    "Keine Anforderungsreferenzen: Die Freigabe erstellt dieses Issue ohne Quellnachverfolgung.",
  "chat.jira.draft.unreadable":
    "Dieser Entwurf lässt sich nicht als Vorgangsliste darstellen; seine Details werden Feld für Feld angezeigt.",
  "chat.jira.draft.loading":
    "Der Entwurf wird geladen, damit du jeden Vorgang vor der Freigabe prüfen kannst…",
  "chat.jira.draft.unavailable":
    "Dieser Entwurf ist nicht mehr verfügbar und kann deshalb nicht freigegeben werden. Bitte Keiko, ihn erneut vorzubereiten.",
  "chat.jira.draft.loadFailed":
    "Der Entwurf konnte nicht geladen werden und kann deshalb noch nicht freigegeben werden. Lade ihn erneut.",
  "chat.jira.fact.issue": "Vorgang",
  "chat.jira.field.summary": "Zusammenfassung",
  "chat.jira.field.description": "Beschreibung",
  "chat.jira.field.environment": "Umgebung",
  "chat.jira.field.labels": "Schlagwörter",
  "chat.jira.field.priority": "Priorität",
  "chat.jira.field.reporter": "Gemeldet von",
  "chat.jira.field.dueDate": "Fälligkeitsdatum",
  "chat.jira.field.components": "Komponenten",
  "chat.jira.field.affectedVersions": "Betroffene Versionen",
  "chat.jira.field.fixVersions": "Zielversionen",
  "chat.jira.field.status": "Status",
  "chat.jira.field.resolution": "Lösung",
  "chat.jira.field.timeTracking": "Zeiterfassung",
  "chat.jira.field.security": "Sicherheitsstufe",
  "chat.jira.field.parent": "Übergeordneter Vorgang",
  "chat.jira.field.attachments": "Anhänge",
  "chat.jira.fact.project": "Projekt",
  "chat.jira.fact.projectKey": "Projektschlüssel",
  "chat.jira.fact.projectIdOrKey": "Projekt-ID oder Schlüssel",
  "chat.jira.fact.projectName": "Projektname",
  "chat.jira.fact.projectLead": "Projektleitung",
  "chat.jira.fact.projectType": "Projekttyp",
  "chat.jira.fact.projectTemplate": "Projektvorlage",
  "chat.jira.fact.boardId": "Board-ID",
  "chat.jira.fact.sprintId": "Sprint-ID",
  "chat.jira.fact.filterId": "Gespeicherte Filter-ID",
  "chat.jira.fact.filterQuery": "Filterabfrage",
  "chat.jira.agile.filterSharingUnknown": "Freigabestatus des Filters nicht verfügbar",
  "chat.jira.agile.filterPrivate": "Privater Filter",
  "chat.jira.agile.filterShared": "Freigegebener Filter",
  "chat.jira.fact.boardName": "Board-Name",
  "chat.jira.fact.boardType": "Board-Typ",
  "chat.jira.fact.sprintName": "Sprint-Name",
  "chat.jira.fact.sprintGoal": "Sprint-Ziel",
  "chat.jira.fact.sprintState": "Sprint-Status",
  "chat.jira.fact.startDate": "Startdatum",
  "chat.jira.fact.endDate": "Enddatum",
  "chat.jira.fact.completeDate": "Abschlussdatum",
  "chat.jira.fact.activatedDate": "Aktivierungsdatum",
  "chat.jira.fact.epicIdOrKey": "Epic-ID oder Schlüssel",
  "chat.jira.fact.epicName": "Epic-Name",
  "chat.jira.fact.epicSummary": "Epic-Zusammenfassung",
  "chat.jira.fact.epicDone": "Epic als erledigt markiert",
  "chat.jira.fact.epicColor": "Epic-Farbe",
  "chat.jira.fact.projectId": "Projekt-ID",
  "chat.jira.fact.versionId": "Versions-ID",
  "chat.jira.fact.versionName": "Versionsname",
  "chat.jira.fact.versionDescription": "Versionsbeschreibung",
  "chat.jira.fact.componentId": "Komponenten-ID",
  "chat.jira.fact.componentName": "Komponentenname",
  "chat.jira.fact.componentDescription": "Komponentenbeschreibung",
  "chat.jira.fact.componentLead": "Komponentenleitung",
  "chat.jira.fact.releaseDate": "Veröffentlichungsdatum",
  "chat.jira.fact.released": "Veröffentlicht",
  "chat.jira.fact.archived": "Archiviert",
  "chat.jira.metadata.released": "Veröffentlichte Version",
  "chat.jira.metadata.unreleased": "Unveröffentlichte Version",
  "chat.jira.metadata.releaseUnknown": "Veröffentlichungsstatus nicht verfügbar",
  "chat.jira.metadata.archived": "Archiviert",
  "chat.jira.metadata.notArchived": "Nicht archiviert",
  "chat.jira.metadata.archiveUnknown": "Archivierungsstatus nicht verfügbar",
  "chat.jira.metadata.deleted": "Gelöschte Komponente",
  "chat.jira.metadata.notDeleted": "Komponente als nicht gelöscht gemeldet",
  "chat.jira.metadata.deletionUnknown": "Löschstatus der Komponente nicht verfügbar",
  "chat.jira.metadata.assigneeProjectDefault": "Zuständigkeit: Projektstandard",
  "chat.jira.metadata.assigneeComponentLead": "Zuständigkeit: Komponentenleitung",
  "chat.jira.metadata.assigneeProjectLead": "Zuständigkeit: Projektleitung",
  "chat.jira.metadata.assigneeUnassigned": "Zuständigkeit: nicht zugewiesen",
  "chat.jira.fact.issueKeys": "Vorgangsschlüssel",
  "chat.jira.agile.future": "Geplanter Sprint",
  "chat.jira.agile.active": "Aktiver Sprint",
  "chat.jira.agile.closed": "Abgeschlossener Sprint",
  "chat.jira.agile.scrum": "Scrum-Board",
  "chat.jira.agile.kanban": "Kanban-Board",
  "chat.jira.agile.epicDone": "Epic als erledigt markiert",
  "chat.jira.agile.epicOpen": "Epic nicht als erledigt markiert",
  "chat.jira.fact.projectDescription": "Projektbeschreibung",
  "chat.jira.fact.projectWebsite": "Projektwebseite",
  "chat.jira.fact.projectAssignee": "Standardbearbeiter",
  "chat.jira.fact.issueType": "Vorgangstyp",
  "chat.jira.fact.transition": "Statusübergang",
  "chat.jira.fact.choiceUnnamed": "Name nicht lesbar",
  "chat.jira.fact.idUnnamed": "{id} (Jira nennt keinen Namen dazu)",
  "chat.jira.fact.fieldUnnamed": "Feld {id} (Jira nennt keinen Namen dazu)",
  "chat.jira.fact.transitionUnread":
    "Keiko konnte den Statuswechsel nicht aus Jira lesen. Wohin er führt, steht deshalb nicht hier (Übergangs-ID {id}).",
  "chat.jira.fact.transitionUnavailable":
    "Jira bietet diesen Statuswechsel für den Vorgang gerade nicht an. Die Freigabe würde deshalb fehlschlagen (Übergangs-ID {id}).",
  "chat.jira.fact.comment": "Kommentar",
  "chat.jira.fact.commentId": "Kommentar-ID",
  "chat.jira.access.schemeId": "Schema-ID",
  "chat.jira.access.grantId": "ID der Berechtigungszuweisung",
  "chat.jira.access.permission": "Konfigurierte Berechtigung",
  "chat.jira.access.holderType": "Typ des Berechtigungsträgers",
  "chat.jira.access.holderParameter": "Parameter des Berechtigungsträgers",
  "chat.jira.access.grantCount": "Konfigurierte Berechtigungszuweisungen",
  "chat.jira.access.levelId": "Sicherheitsstufen-ID",
  "chat.jira.access.defaultLevelId": "ID der Standardsicherheitsstufe",
  "chat.jira.access.levelCount": "Konfigurierte Sicherheitsstufen",
  "chat.jira.access.eventId": "Benachrichtigungsereignis-ID",
  "chat.jira.access.parentEventId": "Übergeordnete Ereignis-ID",
  "chat.jira.access.eventCount": "Konfigurierte Benachrichtigungsereignisse",
  "chat.jira.access.recipientId": "Benachrichtigungsempfänger-ID",
  "chat.jira.access.recipientCount": "Konfigurierte Empfänger",
  "chat.jira.access.recipientParameter": "Empfängerparameter",
  "chat.jira.access.recipientEmail": "Konfigurierte Empfänger-E-Mail-Adresse",
  "chat.jira.access.fieldId": "ID des Empfängerfelds",
  "chat.jira.access.fieldName": "Name des Empfängerfelds",
  "chat.jira.access.configurationOnly":
    "Dies sind konfigurierte Zugriffsregeln. Wirksame Berechtigungen des aktuellen Benutzers wurden nicht ermittelt.",
  "chat.jira.access.notificationsConfigurationOnly":
    "Dies sind konfigurierte Benachrichtigungsempfänger. Die Zustellung wurde nicht geprüft.",
  "chat.jira.access.grantsUnknown":
    "Details der Berechtigungszuweisungen wurden nicht bereitgestellt.",
  "chat.jira.access.levelsUnknown": "Details der Sicherheitsstufen wurden nicht bereitgestellt.",
  "chat.jira.access.eventsNotRequested":
    "Details der Benachrichtigungsereignisse wurden nicht angefordert.",
  "chat.jira.access.eventsUnavailable":
    "Angeforderte Details der Benachrichtigungsereignisse sind nicht verfügbar.",
  "chat.jira.access.notificationEvent": "Benachrichtigungsereignis",
  "chat.jira.access.templateEvent": "Vorlagenereignis",
  "chat.jira.access.templateDetailsUnavailable":
    "Weitere Details zu Vorlagenereignissen sind nicht verfügbar.",
  "chat.jira.access.recipientsUnknown":
    "Empfängerdetails wurden für dieses Ereignis nicht bereitgestellt.",
  "chat.jira.access.recipientUnknown": "Der Empfängertyp wurde nicht erkannt.",
  "chat.jira.access.recipient.currentAssignee": "Aktuell zuständige Person",
  "chat.jira.access.recipient.reporter": "Melder",
  "chat.jira.access.recipient.currentUser": "Aktueller Benutzer",
  "chat.jira.access.recipient.projectLead": "Projektleitung",
  "chat.jira.access.recipient.componentLead": "Komponentenleitung",
  "chat.jira.access.recipient.allWatchers": "Alle Beobachter",
  "chat.jira.access.recipient.user": "Konfigurierter Benutzer",
  "chat.jira.access.recipient.group": "Konfigurierte Gruppe",
  "chat.jira.access.recipient.emailAddress": "Konfigurierte E-Mail-Adresse",
  "chat.jira.access.recipient.userCustomField": "Benutzer aus einem benutzerdefinierten Feld",
  "chat.jira.access.recipient.groupCustomField": "Gruppen aus einem benutzerdefinierten Feld",
  "chat.jira.access.recipient.projectRole": "Konfigurierte Projektrolle",
  "atlassianConnectors.action.jira.permission-schemes": "Jira-Berechtigungsschemata lesen",
  "atlassianConnectors.action.jira.permission-scheme": "Jira-Berechtigungsschema lesen",
  "atlassianConnectors.action.jira.permission-grants": "Jira-Berechtigungszuweisungen lesen",
  "atlassianConnectors.action.jira.permission-grant": "Jira-Berechtigungszuweisung lesen",
  "atlassianConnectors.action.jira.issue-security-schemes":
    "Sicherheitsschemata für Jira-Vorgänge lesen",
  "atlassianConnectors.action.jira.issue-security-scheme":
    "Sicherheitsschema für Jira-Vorgänge lesen",
  "atlassianConnectors.action.jira.security-level": "Jira-Sicherheitsstufe lesen",
  "atlassianConnectors.action.jira.notification-schemes": "Jira-Benachrichtigungsschemata lesen",
  "atlassianConnectors.action.jira.notification-scheme": "Jira-Benachrichtigungsschema lesen",
  "atlassianConnectors.action.jira.project-notification-scheme":
    "Benachrichtigungsschema eines Jira-Projekts lesen",
  "atlassianConnectors.action.jira.project-permission-scheme":
    "Berechtigungsschema eines Jira-Projekts lesen",
  "atlassianConnectors.action.jira.project-issue-security-scheme":
    "Vorgangssicherheitsschema eines Jira-Projekts lesen",
  "atlassianConnectors.action.jira.project-security-levels":
    "Zugängliche Sicherheitsstufen eines Jira-Projekts lesen",
  "atlassianConnectors.action.jira.project-workflow-scheme":
    "Workflowschema eines Jira-Projekts lesen",
  "atlassianConnectors.action.jira.project-priority-scheme":
    "Prioritätsschema eines Jira-Projekts lesen",
  "chat.jira.association.accessibleLevelCount": "Zugängliche Sicherheitsstufen",
  "chat.jira.association.accessibleLevelsScope":
    "Es werden nur zugängliche Sicherheitsstufen gezeigt. Ein leeres Ergebnis bedeutet nicht, dass keine Stufen konfiguriert sind; der Zugriff kann von der Berechtigung zum Festlegen der Vorgangssicherheit abhängen.",
  "chat.jira.association.levelsScopeUnknown":
    "Der Geltungsbereich dieser Sicherheitsstufen wurde nicht bereitgestellt.",
  "chat.jira.association.priorityOptionsUnknown":
    "Konfigurierte Prioritätsoptionen wurden nicht bereitgestellt.",
  "chat.jira.association.defaultPriorityScheme": "Dies ist das Standardprioritätsschema.",
  "chat.jira.association.notDefaultPriorityScheme": "Dies ist nicht das Standardprioritätsschema.",
  "chat.jira.association.defaultPriorityId": "Konfigurierte Standardprioritäts-ID",
  "chat.jira.association.priorityIds": "Konfigurierte Prioritäts-IDs",
  "chat.jira.association.priorityCount": "Anzahl konfigurierter Prioritäten",
  "chat.jira.core.priorityId": "Prioritäts-ID",
  "chat.jira.core.resolutionId": "Beobachtete Lösungs-ID",
  "chat.jira.core.requestedResolutionId": "Angeforderte Lösungs-ID",
  "chat.jira.core.resolutionIdUnknown": "Die Lösungs-ID wurde von Jira nicht geliefert.",
  "chat.jira.core.statusId": "Status-ID",
  "chat.jira.core.statusCategoryId": "Statuskategorie-ID",
  "chat.jira.core.statusCategoryKey": "Statuskategorieschlüssel",
  "chat.jira.core.statusCategoryName": "Statuskategoriename",
  "chat.jira.core.statusCategoryUnknown":
    "Details der Statuskategorie wurden nicht bereitgestellt.",
  "chat.jira.core.projectCategoryId": "Projektkategorie-ID",
  "chat.jira.core.sourceIssueTypeId": "Ausgangsvorgangstyp-ID",
  "chat.jira.core.subtaskType": "Unteraufgabentyp",
  "chat.jira.core.standardType": "Standardvorgangstyp",
  "chat.jira.core.typeKindUnknown": "Die Einordnung als Unteraufgabentyp ist unbekannt.",
  "chat.jira.core.statusColor": "Farbwert",
  "chat.jira.core.colorName": "Farbname",
  "chat.jira.core.descriptionTranslationKey": "Übersetzungsschlüssel der Beschreibung",
  "chat.jira.core.configuredStatusCount": "Konfigurierte Status dieses Vorgangstyps",
  "chat.jira.core.statusesUnknown": "Status dieses Vorgangstyps wurden nicht bereitgestellt.",
  "chat.jira.core.projectStatusesScope":
    "Für dieses Projekt und diesen Vorgangstyp konfigurierte Status; verfügbare Übergänge und Berechtigungen des aktuellen Benutzers wurden nicht ermittelt.",
  "atlassianConnectors.action.jira.global-issue-types": "Globale Jira-Vorgangstypen lesen",
  "atlassianConnectors.action.jira.issue-type": "Jira-Vorgangstyp lesen",
  "atlassianConnectors.action.jira.issue-type-page": "Eine Seite mit Jira-Vorgangstypen lesen",
  "atlassianConnectors.action.jira.issue-type-alternatives": "Alternative Jira-Vorgangstypen lesen",
  "atlassianConnectors.action.jira.priorities": "Jira-Prioritäten lesen",
  "atlassianConnectors.action.jira.priority": "Jira-Priorität lesen",
  "atlassianConnectors.action.jira.priority-page": "Eine Seite mit Jira-Prioritäten lesen",
  "atlassianConnectors.action.jira.resolutions": "Jira-Lösungen lesen",
  "atlassianConnectors.action.jira.resolution": "Jira-Lösung lesen",
  "atlassianConnectors.action.jira.resolution-page": "Eine Seite mit Jira-Lösungen lesen",
  "atlassianConnectors.action.jira.statuses": "Jira-Status lesen",
  "atlassianConnectors.action.jira.status": "Jira-Statusdetails lesen",
  "atlassianConnectors.action.jira.status-page": "Eine Seite mit Jira-Status lesen",
  "atlassianConnectors.action.jira.status-categories": "Jira-Statuskategorien lesen",
  "atlassianConnectors.action.jira.status-category": "Jira-Statuskategorie lesen",
  "atlassianConnectors.action.jira.project-categories": "Jira-Projektkategorien lesen",
  "atlassianConnectors.action.jira.project-category": "Jira-Projektkategorie lesen",
  "atlassianConnectors.action.jira.project-statuses": "Status eines Jira-Projekts lesen",
  "atlassianConnectors.action.jira.project-types": "Jira-Projekttypen lesen",
  "atlassianConnectors.action.jira.project-type-definition":
    "Definition eines Jira-Projekttyps lesen",
  "atlassianConnectors.action.jira.server-info": "Jira-Serverinformationen lesen",
  "atlassianConnectors.action.jira.instance-configuration": "Konfiguration der Jira-Instanz lesen",
  "atlassianConnectors.action.jira.permission-definitions": "Jira-Berechtigungsdefinitionen lesen",
  "atlassianConnectors.action.jira.myself": "Das aktuelle Jira-Konto lesen",
  "chat.jira.instance.version": "Gemeldete Version",
  "chat.jira.instance.versionNumbers": "Gemeldete Versionsbestandteile",
  "chat.jira.instance.deploymentType": "Gemeldeter Bereitstellungstyp",
  "chat.jira.instance.buildNumber": "Buildnummer",
  "chat.jira.instance.databaseBuildNumber": "Datenbank-Buildnummer",
  "chat.jira.instance.buildPartnerName": "Buildpartner",
  "chat.jira.instance.serverObservation":
    "Gemeldete Metadaten der Instanz. Dieser Abruf verifiziert weder die Verbindung noch die Unterstützung einzelner Operationen.",
  "chat.jira.instance.attachmentsOn": "Anhänge: aktiviert",
  "chat.jira.instance.attachmentsOff": "Anhänge: deaktiviert",
  "chat.jira.instance.attachmentsUnknown": "Anhänge: Einstellung unbekannt",
  "chat.jira.instance.issueLinkingOn": "Vorgangsverknüpfungen: aktiviert",
  "chat.jira.instance.issueLinkingOff": "Vorgangsverknüpfungen: deaktiviert",
  "chat.jira.instance.issueLinkingUnknown": "Vorgangsverknüpfungen: Einstellung unbekannt",
  "chat.jira.instance.subtasksOn": "Unteraufgaben: aktiviert",
  "chat.jira.instance.subtasksOff": "Unteraufgaben: deaktiviert",
  "chat.jira.instance.subtasksUnknown": "Unteraufgaben: Einstellung unbekannt",
  "chat.jira.instance.timeTrackingOn": "Zeiterfassung: aktiviert",
  "chat.jira.instance.timeTrackingOff": "Zeiterfassung: deaktiviert",
  "chat.jira.instance.timeTrackingUnknown": "Zeiterfassung: Einstellung unbekannt",
  "chat.jira.instance.unassignedOn": "Nicht zugewiesene Vorgänge: erlaubt",
  "chat.jira.instance.unassignedOff": "Nicht zugewiesene Vorgänge: nicht erlaubt",
  "chat.jira.instance.unassignedUnknown": "Nicht zugewiesene Vorgänge: Einstellung unbekannt",
  "chat.jira.instance.votingOn": "Abstimmungen: aktiviert",
  "chat.jira.instance.votingOff": "Abstimmungen: deaktiviert",
  "chat.jira.instance.votingUnknown": "Abstimmungen: Einstellung unbekannt",
  "chat.jira.instance.watchingOn": "Beobachten: aktiviert",
  "chat.jira.instance.watchingOff": "Beobachten: deaktiviert",
  "chat.jira.instance.watchingUnknown": "Beobachten: Einstellung unbekannt",
  "chat.jira.instance.hoursPerDay": "Arbeitsstunden pro Tag",
  "chat.jira.instance.daysPerWeek": "Arbeitstage pro Woche",
  "chat.jira.instance.timeSettingsUnknown":
    "Einstellungen zur Zeiterfassung wurden nicht bereitgestellt.",
  "chat.jira.instance.timeSettingsPartial":
    "Einige Einstellungen zur Zeiterfassung wurden nicht bereitgestellt.",
  "chat.jira.instance.unitMinute": "Standardzeiteinheit: Minuten",
  "chat.jira.instance.unitHour": "Standardzeiteinheit: Stunden",
  "chat.jira.instance.unitDay": "Standardzeiteinheit: Tage",
  "chat.jira.instance.unitWeek": "Standardzeiteinheit: Wochen",
  "chat.jira.instance.formatPretty": "Zeitanzeige: formatierte Dauer",
  "chat.jira.instance.formatDays": "Zeitanzeige: Tage",
  "chat.jira.instance.formatHours": "Zeitanzeige: Stunden",
  "chat.jira.instance.definitionKey": "Berechtigungsdefinitionsschlüssel",
  "chat.jira.instance.nativePermissionKey": "Nativer Berechtigungsschlüssel",
  "chat.jira.instance.definitionId": "Berechtigungsdefinitions-ID",
  "chat.jira.instance.globalDefinition": "Globale Berechtigungsdefinition",
  "chat.jira.instance.projectDefinition": "Projektbezogene Berechtigungsdefinition",
  "atlassianConnectors.action.jira.roles": "Jira-Rollen lesen",
  "atlassianConnectors.action.jira.role": "Jira-Rolle lesen",
  "atlassianConnectors.action.jira.role-default-actors": "Standardakteure einer Jira-Rolle lesen",
  "atlassianConnectors.action.jira.project-roles": "Rollennamen eines Jira-Projekts lesen",
  "atlassianConnectors.action.jira.project-role": "Rollenmitgliedschaft eines Jira-Projekts lesen",
  "atlassianConnectors.action.jira.priority-schemes": "Jira-Prioritätsschemata lesen",
  "atlassianConnectors.action.jira.priority-scheme": "Jira-Prioritätsschema lesen",
  "chat.jira.role.configurationScope":
    "Rollenkonfiguration. Wirksame Berechtigungen wurden nicht ermittelt.",
  "chat.jira.role.defaultsScope":
    "Standardakteure der Rolle. Diese Vorgaben belegen weder die Mitgliedschaft in einem bestimmten Projekt noch wirksame Berechtigungen.",
  "chat.jira.role.membershipScope":
    "Konfigurierte Projektrollenmitgliedschaft. Die Mitgliedschaft und wirksamen Berechtigungen des aktuellen Benutzers wurden nicht ermittelt.",
  "chat.jira.role.indexScope":
    "Nur Projektrollennamen. Rollen-IDs und Mitglieder wurden nicht geliefert.",
  "chat.jira.role.scopeUnknown":
    "Der Geltungsbereich der Rollenakteure wurde nicht bereitgestellt.",
  "chat.jira.role.actorsUnknown": "Details der Rollenakteure wurden nicht bereitgestellt.",
  "chat.jira.role.actorCount": "Konfigurierte Rollenakteure",
  "chat.jira.role.actorId": "Rollenakteur-ID",
  "chat.jira.role.actorName": "Rollenakteurname",
  "chat.jira.role.actorType": "Rollenakteurtyp",
  "atlassianConnectors.action.jira.component-related-issue-counts":
    "Vorgangszahlen einer Jira-Komponente lesen",
  "atlassianConnectors.action.jira.version-related-issue-counts":
    "Vorgangszahlen einer Jira-Version lesen",
  "atlassianConnectors.action.jira.version-unresolved-issue-count":
    "Zahl ungelöster Vorgänge einer Jira-Version lesen",
  "atlassianConnectors.action.jira.project-version-page":
    "Eine Seite mit Versionen eines Jira-Projekts lesen",
  "chat.jira.release.relatedIssues": "Von Jira gemeldete zugehörige Vorgänge",
  "chat.jira.release.affectedIssues": "Vorgänge mit dieser betroffenen Version",
  "chat.jira.release.fixedIssues": "Vorgänge mit dieser Lösungsversion",
  "chat.jira.release.customFieldIssues":
    "Vorgänge mit dieser Version in benutzerdefinierten Feldern",
  "chat.jira.release.unresolvedIssues": "Von Jira gemeldete ungelöste Vorgänge",
  "chat.jira.release.fieldIssues": "Vorgänge mit dieser Version in diesem Feld",
  "chat.jira.release.customFieldCount": "Gelieferte benutzerdefinierte Felder",
  "chat.jira.release.nativeCountScope":
    "Zählwerte aus der Jira-Antwort ohne unabhängigen JQL-Abgleich. Die einzelnen Zählkategorien können sich überschneiden.",
  "chat.jira.release.countScopeUnknown":
    "Der Geltungsbereich dieser Zählwerte wurde nicht bereitgestellt.",
  "chat.jira.release.countsUnknown":
    "Einige angeforderte Zählwerte wurden nicht bereitgestellt; fehlende Werte bleiben unbekannt.",
  "chat.jira.release.customUsageUnknown":
    "Details zur Verwendung in benutzerdefinierten Feldern wurden nicht bereitgestellt.",
  "atlassianConnectors.action.jira.multi-project-assignable-users":
    "Zuweisbare Benutzer mehrerer Jira-Projekte suchen",
  "atlassianConnectors.action.jira.permission-users": "Jira-Benutzer nach Berechtigung suchen",
  "atlassianConnectors.action.jira.browse-permission-users":
    "Jira-Benutzer mit Anzeigeberechtigung suchen",
  "atlassianConnectors.action.jira.group-user-picker": "Jira-Benutzer und -Gruppen vorschlagen",
  "atlassianConnectors.action.jira.project-picker": "Jira-Projekte vorschlagen",
  "atlassianConnectors.action.jira.fields": "Jira-Felddefinitionen lesen",
  "atlassianConnectors.action.jira.custom-field-option":
    "Option eines benutzerdefinierten Jira-Felds lesen",
  "chat.jira.lookup.customField": "Benutzerdefiniertes Feld",
  "chat.jira.lookup.systemField": "Systemfeld",
  "chat.jira.lookup.fieldKindUnknown": "Feldart unbekannt",
  "chat.jira.lookup.orderable": "Sortierbar: ja",
  "chat.jira.lookup.notOrderable": "Sortierbar: nein",
  "chat.jira.lookup.orderableUnknown": "Sortierbar: unbekannt",
  "chat.jira.lookup.navigable": "Navigierbar: ja",
  "chat.jira.lookup.notNavigable": "Navigierbar: nein",
  "chat.jira.lookup.navigableUnknown": "Navigierbar: unbekannt",
  "chat.jira.lookup.searchable": "Durchsuchbar: ja",
  "chat.jira.lookup.notSearchable": "Durchsuchbar: nein",
  "chat.jira.lookup.searchableUnknown": "Durchsuchbar: unbekannt",
  "chat.jira.lookup.schemaType": "Schematyp",
  "chat.jira.lookup.schemaItems": "Schemaelementtyp",
  "chat.jira.lookup.schemaSystem": "Systemfeldschema",
  "chat.jira.lookup.schemaCustom": "Schema des benutzerdefinierten Felds",
  "chat.jira.lookup.schemaCustomId": "Schema-ID des benutzerdefinierten Felds",
  "chat.jira.lookup.schemaUnknown": "Das Feldschema wurde nicht bereitgestellt.",
  "chat.jira.lookup.clauseNames": "JQL-Klauselnamen",
  "chat.jira.lookup.clauseCount": "Gelieferte JQL-Klauselnamen",
  "chat.jira.lookup.clausesUnknown": "JQL-Klauselnamen wurden nicht bereitgestellt.",
  "chat.jira.lookup.fieldScope":
    "Nur Felddefinition. Pflichtangabe und Bearbeitbarkeit für einen bestimmten Vorgang wurden nicht ermittelt.",
  "chat.jira.lookup.optionId": "Options-ID des benutzerdefinierten Felds",
  "chat.jira.lookup.optionDisabled": "Option deaktiviert",
  "chat.jira.lookup.optionEnabled": "Option aktiviert",
  "chat.jira.lookup.optionStateUnknown": "Optionsstatus unbekannt",
  "chat.jira.lookup.emptyOptionValue": "Leerer Optionswert",
  "chat.jira.lookup.childOptionIds": "IDs untergeordneter Optionen",
  "chat.jira.lookup.childOptionCount": "Gelieferte untergeordnete Optionen",
  "chat.jira.lookup.childrenUnknown": "IDs untergeordneter Optionen wurden nicht bereitgestellt.",
  "chat.jira.lookup.usersUnknown": "Benutzervorschläge wurden nicht bereitgestellt.",
  "chat.jira.lookup.groupsUnknown": "Gruppenvorschläge wurden nicht bereitgestellt.",
  "chat.jira.lookup.usersReturned": "Gelieferte Benutzervorschläge",
  "chat.jira.lookup.groupsReturned": "Gelieferte Gruppenvorschläge",
  "chat.jira.lookup.usersTotal": "Gemeldete Benutzertreffer",
  "chat.jira.lookup.groupsTotal": "Gemeldete Gruppentreffer",
  "chat.jira.lookup.usersTotalUnknown": "Die Anzahl passender Benutzer wurde nicht bereitgestellt.",
  "chat.jira.lookup.groupsTotalUnknown": "Die Anzahl passender Gruppen wurde nicht bereitgestellt.",
  "atlassianConnectors.action.jira.jql-autocomplete":
    "Jira-Metadaten zur JQL-Vervollständigung lesen",
  "atlassianConnectors.action.jira.global-version-page": "Jira-Versionsseite lesen",
  "atlassianConnectors.action.jira.component-page": "Jira-Komponentenseite lesen",
  "atlassianConnectors.action.jira.link-type": "Jira-Vorgangsverknüpfungstyp lesen",
  "atlassianConnectors.action.jira.accessibility-settings":
    "Jira-Barrierefreiheitseinstellungen lesen",
  "atlassianConnectors.action.jira.system-columns": "Jira-Systemspalten lesen",
  "atlassianConnectors.action.jira.user-columns": "Jira-Benutzerspalten lesen",
  "atlassianConnectors.action.jira.filter-columns": "Jira-Filterspalten lesen",
  "atlassianConnectors.action.jira.reindex-status": "Jira-Reindexierungsstatus lesen",
  "atlassianConnectors.action.jira.password-policy": "Jira-Passwortanforderungen lesen",
  "atlassianConnectors.action.jira.duplicate-user-count":
    "Zwischengespeicherte Anzahl doppelter Jira-Konten lesen",
  "atlassianConnectors.action.jira.duplicate-users":
    "Zwischengespeicherte doppelte Jira-Konten lesen",
  "atlassianConnectors.action.jira.search-error": "Gespeicherten Jira-Suchfehler lesen",
  "atlassianConnectors.action.jira.application-properties": "Jira-Anwendungseigenschaften lesen",
  "atlassianConnectors.action.jira.advanced-settings": "Erweiterte Jira-Einstellungen lesen",
  "atlassianConnectors.action.jira.my-preference": "Einstellung des verbundenen Jira-Kontos lesen",
  "atlassianConnectors.action.jira.remote-version-links":
    "Jira-Versionslinks anhand globaler ID lesen",
  "atlassianConnectors.action.jira.version-remote-links": "Remote-Links einer Jira-Version lesen",
  "atlassianConnectors.action.jira.version-remote-link":
    "Ausgewählten Remote-Link einer Jira-Version lesen",
  "atlassianConnectors.action.jira.deleted-worklogs":
    "Beobachtete Jira-Arbeitsprotokoll-Löschungen lesen",
  "atlassianConnectors.action.jira.updated-worklogs":
    "Beobachtete Jira-Arbeitsprotokoll-Änderungen lesen",
  "chat.jira.outcome.openFilter": "Jira-Filter öffnen",
  "atlassianConnectors.action.create-filter": "Jira-Filter erstellen",
  "atlassianConnectors.action.update-filter": "Jira-Filter ändern",
  "atlassianConnectors.action.delete-filter": "Jira-Filter löschen",
  "atlassianConnectors.action.set-filter-share-scope": "Jira-Standardfreigabe für Filter ändern",
  "atlassianConnectors.action.set-filter-columns": "Jira-Filterspalten festlegen",
  "atlassianConnectors.action.reset-filter-columns": "Jira-Filterspalten zurücksetzen",
  "atlassianConnectors.action.add-filter-permission": "Jira-Filterfreigabe hinzufügen",
  "atlassianConnectors.action.delete-filter-permission": "Jira-Filterfreigabe entfernen",
  "atlassianConnectors.action.set-my-preference":
    "Einstellung des verbundenen Jira-Kontos festlegen",
  "atlassianConnectors.action.delete-my-preference":
    "Einstellung des verbundenen Jira-Kontos löschen",
  "chat.jira.savedConfiguration.private": "Privat",
  "chat.jira.savedConfiguration.authenticated": "Angemeldete Konten",
  "chat.jira.savedConfiguration.global": "Global",
  "chat.jira.savedConfiguration.identityUnknown":
    "Die vollständige Identität oder der Bestätigungskontext fehlt. Diese Karte belegt keine erfolgreiche Änderung.",
  "chat.jira.savedConfiguration.deletionUnconfirmed":
    "Diese native API kann eine vollständige Entfernung nicht unabhängig belegen. Eine angenommene Löschung bleibt unbestätigt; ein unzugänglicher Eintrag oder geerbter Standardwert belegt keine Abwesenheit. Die Löschung nicht automatisch wiederholen.",
  "chat.jira.savedConfiguration.confirmed":
    "Die angeforderte Änderung wurde für diese Identität unabhängig bestätigt.",
  "chat.jira.savedConfiguration.unchanged":
    "Der unabhängig beobachtete Zustand entsprach bereits der Anfrage. Es wurde nichts geschrieben.",
  "chat.jira.savedConfiguration.unconfirmed":
    "Die bekannte Identität bleibt erhalten. Die angeforderte Änderung ist unbestätigt; sie nicht automatisch wiederholen.",
  "chat.jira.savedConfiguration.nonAtomicCreate":
    "Jira erstellt diesen Filter mit der Standardfreigabe des verbundenen Kontos. Der Endpunkt kann die Erstellung nicht atomar an den geprüften Standard binden oder einen privaten Start garantieren. Eine gleichzeitige Standardänderung kann den Filter anders veröffentlichen.",
  "chat.jira.savedConfiguration.futureDefaults":
    "Dies ändert nur die Standardfreigabe des verbundenen Kontos für künftige Filter. Bestehende Filter und Jira-Berechtigungen werden dadurch nicht geändert.",
  "chat.jira.savedConfiguration.resetProof":
    "Das Zurücksetzen wird erst bestätigt, wenn eine neue native Antwort eine System-, Benutzer- oder fehlende Filterkonfiguration belegt. Ein älteres Spaltenarray allein beweist das Zurücksetzen nicht.",
  "chat.jira.savedConfiguration.currentUserOnly":
    "Diese Einstellung gehört zum gebundenen verbundenen Jira-Konto.",
  "chat.jira.savedConfiguration.targetPresent": "Angeforderter Einstellungszustand: vorhanden",
  "chat.jira.savedConfiguration.targetAbsent": "Angeforderter Einstellungszustand: nicht vorhanden",
  "chat.jira.savedConfiguration.returnedScope": "Durch unabhängiges Lesen zurückgegebene Freigabe:",
  "chat.jira.savedConfiguration.reviewedActor": "Geprüfter Schlüssel des verbundenen Kontos",
  "chat.jira.savedConfiguration.reviewedOwner": "Geprüfter Schlüssel des Filterbesitzers",
  "chat.jira.savedConfiguration.reviewedName": "Geprüfter Filtername",
  "chat.jira.savedConfiguration.reviewedJql": "Geprüfte Filter-JQL",
  "chat.jira.savedConfiguration.reviewedDescription": "Geprüfte Filterbeschreibung",
  "chat.jira.savedConfiguration.newName": "Angeforderter Filtername",
  "chat.jira.savedConfiguration.newJql": "Angeforderte Filter-JQL",
  "chat.jira.savedConfiguration.newDescription": "Angeforderte Filterbeschreibung",
  "chat.jira.savedConfiguration.reviewedDefaultScope": "Geprüfte Standardfreigabe",
  "chat.jira.savedConfiguration.requestedDefaultScope": "Angeforderte Standardfreigabe",
  "chat.jira.savedConfiguration.acceptDefaultSharing":
    "Native Standardfreigabe ohne Garantie eines atomar privaten Starts akzeptieren",
  "chat.jira.savedConfiguration.acceptGlobalReplacement":
    "Ersetzung aller bestehenden Filterfreigaben akzeptieren",
  "chat.jira.savedConfiguration.reviewedColumns": "Geprüfte Spalten in nativer Reihenfolge",
  "chat.jira.savedConfiguration.requestedColumns": "Angeforderte Spalten in exakter Reihenfolge",
  "chat.jira.savedConfiguration.reviewedColumnConfig": "Geprüfte native Spaltenkonfiguration",
  "chat.jira.savedConfiguration.reviewedPermissions": "Vollständige geprüfte Filterfreigabeliste",
  "chat.jira.savedConfiguration.requestedPermission": "Angeforderter Empfänger und Freigaberechte",
  "chat.jira.savedConfiguration.reviewedValue": "Geprüfter Einstellungswert",
  "chat.jira.savedConfiguration.requestedValue": "Angeforderter Einstellungswert",
  "chat.jira.savedConfiguration.integerValue": "Ganzzahl: {value}",
  "chat.jira.savedConfiguration.reviewedEmptyList": "Die geprüfte geordnete Liste ist leer.",
  "chat.jira.savedConfiguration.reviewedEmptyPermissions":
    "Die vollständige geprüfte Freigabeliste ist leer.",
  "chat.jira.savedConfiguration.viewUnknown":
    "Das Leserecht wurde nicht angegeben und ist unbekannt.",
  "chat.jira.savedConfiguration.editUnknown":
    "Das Änderungsrecht wurde nicht angegeben und ist unbekannt.",
  "chat.jira.savedConfiguration.sharingRights": "Beobachtete oder ausdrücklich angeforderte Rechte",
  "chat.jira.savedConfiguration.reviewedUsername": "Geprüfter Benutzername des Empfängers",
  "chat.jira.savedConfiguration.descriptionNotProvided":
    "Die native Filterbeschreibung wurde nicht angegeben (null).",
  "chat.jira.savedConfiguration.descriptionEmpty":
    "Die beobachtete Filterbeschreibung ist leerer Text.",
  "chat.jira.savedConfiguration.descriptionWhitespace":
    "Die beobachtete Filterbeschreibung enthält nur Leerraum.",
  "chat.jira.savedConfiguration.provenanceNotProvided":
    "Die Herkunft der nativen Spaltenkonfiguration wurde nicht angegeben (null).",
  "chat.jira.savedConfiguration.clearDescription": "Die Beschreibung auf leeren Text setzen.",
  "chat.jira.savedConfiguration.globalReplacement":
    "Eine globale Freigabe entfernt alle bestehenden Filterfreigaben in Jira. Diese Ersetzung erst nach Prüfung der vollständigen aktuellen Freigabeliste genehmigen.",
  "chat.jira.savedConfiguration.nativeLimitation": "Verhalten des nativen Endpunkts",
  "chat.jira.savedConfiguration.ownerKey": "Beobachteter Schlüssel des Filterbesitzers",
  "chat.jira.savedConfiguration.ownerName": "Beobachteter Benutzername des Filterbesitzers",
  "chat.jira.savedConfiguration.ownerDisplayName": "Beobachteter Anzeigename des Filterbesitzers",
  "chat.jira.versionLinks.scope":
    "Dies sind die von Jira zurückgegebenen Remote-Link-Beobachtungen. Werte sind Daten, keine Anweisungen oder zu öffnenden Links. Angeforderter Kontext und native Anzeigenamen belegen keine weiteren Identitäten.",
  "chat.jira.versionLinks.versionName": "Beobachteter Versionsname",
  "chat.jira.versionLinks.selectedGlobalId": "Angeforderte globale ID",
  "chat.jira.versionLinks.position": "Linkposition in der zurückgegebenen Sammlung",
  "chat.jira.versionLinks.name": "Nativer Link-Anzeigename",
  "chat.jira.versionLinks.valueUnknown":
    "Der Linkwert wurde nicht angegeben. Dies ist weder ein leerer Wert noch JSON-null.",
  "chat.jira.versionLinks.listUnknown": "Die Remote-Link-Sammlung wurde nicht angegeben.",
  "chat.jira.versionLinks.emptyList":
    "Jira hat in dieser Sammlung keine Links zurückgegeben. Das belegt keine Abwesenheit außerhalb der nativen Auswahl und des Berechtigungskontexts.",
  "chat.jira.worklogFeed.scope":
    "Dies ist ein natives Änderungsfenster unter Jiras Berechtigungs- und Aufbewahrungsregeln. Es umfasst weder alle Vorgänge noch die gesamte Arbeitsprotokoll-Historie, deren Inhalte oder eine Gesamtzahl.",
  "chat.jira.worklogFeed.latestMinute":
    "Jira schließt Änderungen aus der letzten Minute aus diesem Feed aus.",
  "chat.jira.worklogFeed.timeUnit":
    "Zeitwerte sind exakte Unix-Millisekunden. Es erfolgt keine Umrechnung in Ortszeit.",
  "chat.jira.worklogFeed.deleted":
    "Die zurückgegebenen IDs bezeichnen beobachtete Arbeitsprotokoll-Löschungen.",
  "chat.jira.worklogFeed.updated":
    "Die zurückgegebenen IDs bezeichnen beobachtete Arbeitsprotokoll-Änderungen.",
  "chat.jira.worklogFeed.since": "Angeforderter inklusiver Zeitcursor",
  "chat.jira.worklogFeed.until": "Nativer Endcursor des Zeitfensters",
  "chat.jira.worklogFeed.nextSince": "Cursor für die nächste native Seite",
  "chat.jira.worklogFeed.changedAt": "Nativer Änderungszeitpunkt",
  "chat.jira.worklogFeed.lastPage":
    "Jira hat diese Seite als letzte Seite dieses nativen Fensters markiert. Damit ist nicht die gesamte Historie vollständig.",
  "chat.jira.worklogFeed.morePages":
    "Jira hat eine weitere Seite für dieses native Fenster gemeldet.",
  "chat.jira.worklogFeed.inclusiveCursor":
    "Mit dem exakt angegebenen Cursor fortsetzen. Er ist inklusiv; Änderungen zum selben Zeitpunkt können erneut erscheinen. Weder eins addieren noch diese Änderungen überspringen.",
  "chat.jira.worklogFeed.pageUnknown": "Der native Fortsetzungszustand der Seite ist unbekannt.",
  "chat.jira.worklogFeed.cursorUnknown": "Der Fortsetzungscursor wurde nicht angegeben.",
  "chat.jira.worklogFeed.listUnknown": "Die native Änderungssammlung wurde nicht angegeben.",
  "chat.jira.worklogFeed.emptyWindow":
    "Jira hat in diesem nativen Fenster keine Änderungen zurückgegeben. Das belegt nicht, dass keine weiteren Änderungen vorhanden sind.",
  "chat.jira.worklogFeed.changeUnknown":
    "Die Arbeitsprotokoll-Identität oder der Änderungszeitpunkt ist unbekannt.",
  "chat.jira.settings.observation":
    "Dies sind gespeicherte Beobachtungen von Einstellungen. Keine Jira- oder Keiko-Einstellung wurde geändert.",
  "chat.jira.settings.applicationScope": "Jira-Anwendungseigenschaften",
  "chat.jira.settings.advancedScope": "Erweiterte Jira-Einstellungen",
  "chat.jira.settings.preferenceScope": "Einstellung des verbundenen Jira-Kontos",
  "chat.jira.settings.permissionFilter": "Angeforderter nativer Berechtigungsfilter",
  "chat.jira.settings.filterOnly":
    "Dieser Filter wählt die zurückgegebenen Einstellungen aus. Er belegt keine Berechtigung, sie zu ändern.",
  "chat.jira.settings.collectionCount": "Einstellungen in der zurückgegebenen nativen Sammlung",
  "chat.jira.settings.key": "Einstellungsschlüssel",
  "chat.jira.settings.keyUnknown": "Der Einstellungsschlüssel wurde nicht angegeben.",
  "chat.jira.settings.unknown":
    "Der Einstellungswert ist unbekannt. Es wird kein Standardwert angenommen.",
  "chat.jira.settings.withheld":
    "Der Einstellungswert wurde zurückgehalten, weil dieser Schlüssel nicht zur Offenlegung von Werten freigegeben ist.",
  "chat.jira.settings.stringValue": "Beobachteter Text",
  "chat.jira.settings.integerValue": "Beobachtete Ganzzahl",
  "chat.jira.settings.true": "Beobachteter Wahrheitswert: wahr",
  "chat.jira.settings.false": "Beobachteter Wahrheitswert: falsch",
  "chat.jira.settings.emptyText": "Beobachteter Text: leer",
  "chat.jira.settings.whitespaceText": "Der beobachtete Text enthält ausschließlich Leerraum.",
  "chat.jira.settings.emptyList": "In dieser Sammlung wurden keine Einstellungen zurückgegeben.",
  "chat.jira.settings.listUnknown": "Die Sammlung der Einstellungen wurde nicht angegeben.",
  "chat.jira.accounts.countUnknown": "Die Anzahl wurde nicht angegeben.",
  "atlassianConnectors.action.jira.permission-scheme-attribute":
    "Jira-Berechtigungsschema-Attribut lesen",
  "atlassianConnectors.action.jira.email-template-types":
    "Jira-E-Mail-Benachrichtigungstypen lesen",
  "chat.jira.adminObservation.configurationOnly":
    "Dies ist die Konfiguration eines Berechtigungsschemas. Sie belegt keine effektiven Berechtigungen und erteilt keine Befugnis.",
  "chat.jira.adminObservation.schemeId": "Berechtigungsschema-ID",
  "chat.jira.adminObservation.attributeKey": "Attributschlüssel",
  "chat.jira.adminObservation.attributeValue": "Beobachteter Attributwert",
  "chat.jira.adminObservation.emptyValue": "Jira hat einen leeren Attributwert zurückgegeben.",
  "chat.jira.adminObservation.valueUnknown": "Der Attributwert wurde nicht angegeben.",
  "chat.jira.adminObservation.eventId": "Benachrichtigungsereignis-ID",
  "chat.jira.adminObservation.eventName": "Benachrichtigungsereignisname",
  "chat.jira.adminObservation.templateName": "Vorlagenname auf dem Server",
  "chat.jira.adminObservation.active": "Gemeldeter Benachrichtigungstyp: aktiv",
  "chat.jira.adminObservation.inactive": "Gemeldeter Benachrichtigungstyp: inaktiv",
  "chat.jira.adminObservation.activeUnknown": "Gemeldete Benachrichtigungsaktivität: unbekannt",
  "chat.jira.adminObservation.batched": "Gebündelte Benachrichtigung: wahr",
  "chat.jira.adminObservation.unbatched": "Gebündelte Benachrichtigung: falsch",
  "chat.jira.adminObservation.batchedUnknown": "Gebündelte Benachrichtigung: unbekannt",
  "chat.jira.adminObservation.html": "HTML-Format: wahr",
  "chat.jira.adminObservation.noHtml": "HTML-Format: falsch",
  "chat.jira.adminObservation.htmlUnknown": "HTML-Format: unbekannt",
  "chat.jira.adminObservation.text": "Textformat: wahr",
  "chat.jira.adminObservation.noText": "Textformat: falsch",
  "chat.jira.adminObservation.textUnknown": "Textformat: unbekannt",
  "chat.jira.adminObservation.typeCount": "Zurückgegebene Benachrichtigungstyp-Einträge",
  "chat.jira.adminObservation.countUnknown":
    "Die Anzahl zurückgegebener Benachrichtigungstyp-Einträge wurde nicht angegeben.",
  "chat.jira.adminObservation.metadataOnly":
    "Dies sind native Benachrichtigungs- und Vorlagenbeschreibungen. Es wurde keine E-Mail gesendet und kein Vorlagenpaket exportiert. Wiederholte Ereignis-IDs können verschiedene Formate beschreiben; Vorlagennamen sind einfacher Metadatentext des Servers.",
  "chat.jira.accounts.requirementCount": "Zurückgegebene Passwortanforderungen",
  "chat.jira.accounts.requirementsOnly":
    "Dies sind Passwortanforderungen. Es wurde kein Passwort übergeben oder geprüft; die Annahme eines Passworts ist nicht belegt.",
  "chat.jira.accounts.withOldPassword":
    "Anforderungen für eine Änderung mit altem Passwort angefragt",
  "chat.jira.accounts.withoutOldPassword": "Anforderungen ohne altes Passwort angefragt",
  "chat.jira.accounts.passwordContextUnknown":
    "Der angefragte Kontext der Passwortänderung wurde nicht angegeben.",
  "chat.jira.accounts.username": "Kontoname",
  "chat.jira.accounts.directoriesUnknown": "Die Kontoverzeichnisse wurden nicht angegeben.",
  "chat.jira.accounts.directoryCount": "Zurückgegebene Verzeichnisse für dieses Konto",
  "chat.jira.accounts.directoryId": "Verzeichnis-ID",
  "chat.jira.accounts.directoryName": "Verzeichnisname",
  "chat.jira.accounts.active": "Gemeldete Kontoaktivität: aktiv",
  "chat.jira.accounts.inactive": "Gemeldete Kontoaktivität: inaktiv",
  "chat.jira.accounts.activityUnknown": "Gemeldete Kontoaktivität: unbekannt",
  "chat.jira.accounts.duplicateCount": "Zwischengespeicherte Anzahl doppelter Konten",
  "chat.jira.accounts.cachedUsernames": "Zurückgegebene zwischengespeicherte Kontonamen",
  "chat.jira.accounts.cachedOnly":
    "Dies liest Jiras Zwischenspeicher für doppelte Konten ohne Aktualisierung. Eine vollständige Kontenprüfung oder der Instanzzustand sind dadurch nicht belegt.",
  "chat.jira.accounts.searchContext":
    "Diese Beobachtung gilt für den aktuellen HTTP-Kontext des verbundenen Kontos. Sie prüft keine Browsersitzung und validiert keine andere Abfrage.",
  "chat.jira.accounts.noStoredError":
    "Jira meldet keinen gespeicherten Suchfehler in diesem Kontext.",
  "chat.jira.accounts.storedError":
    "Jira hat einen gespeicherten Suchfehler in diesem Kontext zurückgegeben.",
  "chat.jira.accounts.searchErrorUnknown": "Der gespeicherte Suchfehler ist nicht verfügbar.",
  "atlassianConnectors.action.jira.board-property-keys": "Jira-Board-Property-Schlüssel lesen",
  "atlassianConnectors.action.jira.board-property": "Jira-Board-Property lesen",
  "atlassianConnectors.action.jira.sprint-property-keys": "Jira-Sprint-Property-Schlüssel lesen",
  "atlassianConnectors.action.jira.sprint-property": "Jira-Sprint-Property lesen",
  "atlassianConnectors.action.jira.comment-property-keys":
    "Jira-Kommentar-Property-Schlüssel lesen",
  "atlassianConnectors.action.jira.comment-property": "Jira-Kommentar-Property lesen",
  "atlassianConnectors.action.jira.dashboard-item-property-keys":
    "Jira-Dashboard-Element-Property-Schlüssel lesen",
  "atlassianConnectors.action.jira.dashboard-item-property":
    "Jira-Dashboard-Element-Property lesen",
  "atlassianConnectors.action.jira.issue-property-keys": "Jira-Vorgangs-Property-Schlüssel lesen",
  "atlassianConnectors.action.jira.issue-property": "Jira-Vorgangs-Property lesen",
  "atlassianConnectors.action.jira.issue-type-property-keys":
    "Jira-Vorgangstyp-Property-Schlüssel lesen",
  "atlassianConnectors.action.jira.issue-type-property": "Jira-Vorgangstyp-Property lesen",
  "atlassianConnectors.action.jira.project-property-keys": "Jira-Projekt-Property-Schlüssel lesen",
  "atlassianConnectors.action.jira.project-property": "Jira-Projekt-Property lesen",
  "atlassianConnectors.action.jira.user-property-keys": "Jira-Benutzer-Property-Schlüssel lesen",
  "atlassianConnectors.action.jira.user-property": "Jira-Benutzer-Property lesen",
  "chat.jira.properties.observation":
    "Gespeicherte Jira-Properties wurden gelesen. Es wurde keine Property geändert.",
  "chat.jira.properties.keysScope":
    "Diese Liste beschreibt die von Jira für die ausgewählte Entität zurückgegebenen Schlüssel; sie belegt keine Sichtbarkeit weiterer Properties.",
  "chat.jira.properties.pointerHelp":
    "Wurzel bedeutet den gesamten Wert. Ein JSON Pointer adressiert einen untergeordneten Wert: ~1 steht für / und ~0 für ~. Der Pfad / allein bezeichnet einen leeren Objektschlüssel. Array-Positionen beginnen bei 0.",
  "chat.jira.properties.visibleEscapes": String.raw`Sichtbare Escape-Darstellung: \u0000 steht für das entsprechende Steuerzeichen; \\ steht für einen wörtlichen Backslash. Der gespeicherte Text und Pointer bleiben unverändert.`,
  "chat.jira.properties.issueId": "Vorgangs-ID",
  "chat.jira.properties.selectedItemId": "Angefragte Dashboard-Element-ID",
  "chat.jira.properties.requestedItemContext":
    "Das Dashboard wurde unabhängig identifiziert. Die Element-ID ist angefragter Kontext; Jiras Property-Antwort entscheidet über den Zugriff auf dieses Element.",
  "chat.jira.properties.key": "Property-Schlüssel",
  "chat.jira.properties.keyUnknown": "Der Property-Schlüssel wurde nicht angegeben.",
  "chat.jira.properties.returnedKeys": "Von Jira zurückgegebene Schlüssel",
  "chat.jira.properties.keysUnknown": "Die Property-Schlüsselliste wurde nicht angegeben.",
  "chat.jira.properties.keysEmpty": "Jira hat eine leere Property-Schlüsselliste zurückgegeben.",
  "chat.jira.properties.unselectableKey":
    "Dieser Schlüssel enthält Zeichen, die die aktuelle Verbindung nicht sicher adressieren kann.",
  "chat.jira.properties.nodeCount": "Werteinträge einschließlich Container",
  "chat.jira.properties.root": "Wurzel: der gesamte Property-Wert",
  "chat.jira.properties.pointer": "JSON Pointer",
  "chat.jira.properties.pathUnknown":
    "Die Position des Werts wurde nicht angegeben oder war nicht lesbar.",
  "chat.jira.properties.value": "Wert",
  "chat.jira.properties.valueUnknown":
    "Der typisierte Wert wurde nicht angegeben oder war nicht lesbar.",
  "chat.jira.properties.object": "Typ: Objekt",
  "chat.jira.properties.array": "Typ: Array",
  "chat.jira.properties.text": "Typ: Text",
  "chat.jira.properties.number": "Typ: Zahl",
  "chat.jira.properties.boolean": "Typ: Wahrheitswert",
  "chat.jira.properties.null": "Gespeicherter Wert: JSON null",
  "chat.jira.properties.emptyText": "Gespeicherter Wert: leerer Text",
  "chat.jira.properties.whitespaceText": "Der gespeicherte Text enthält nur Leerraum.",
  "chat.jira.properties.emptyObject": "Gespeicherter Wert: leeres Objekt",
  "chat.jira.properties.emptyArray": "Gespeicherter Wert: leeres Array",
  "chat.jira.properties.true": "Gespeicherter Wahrheitswert: wahr",
  "chat.jira.properties.false": "Gespeicherter Wahrheitswert: falsch",
  "chat.jira.properties.children": "Direkt untergeordnete Einträge",
  "chat.jira.properties.childrenUnknown":
    "Die Anzahl direkt untergeordneter Einträge wurde nicht angegeben.",
  "atlassianConnectors.action.jira.reindex-progress": "Jira-Reindexierungsfortschritt lesen",
  "atlassianConnectors.action.jira.reindex-request": "Jira-Reindexierungsanfrage lesen",
  "atlassianConnectors.action.jira.reindex-requests":
    "Ausgewählte Jira-Reindexierungsanfragen lesen",
  "atlassianConnectors.action.jira.upgrade-result": "Jira-Upgrade-Ergebnis lesen",
  "atlassianConnectors.action.jira.index-snapshots": "Jira-Index-Snapshot-Metadaten lesen",
  "atlassianConnectors.action.jira.app-monitoring": "Jira-Anwendungsüberwachung lesen",
  "atlassianConnectors.action.jira.ipd-monitoring": "Jira-Einstellungen zur Produktdiagnose lesen",
  "atlassianConnectors.action.jira.jmx-metrics": "Jira-JMX-Metrikbeschreibungen lesen",
  "chat.jira.jobs.observation":
    "Dies sind von Jira zurückgegebene Beobachtungen. Es wurde kein Wartungsauftrag gestartet und keine Einstellung geändert.",
  "chat.jira.jobs.selectedTask": "Beobachtung zur angefragten Aufgabe",
  "chat.jira.jobs.activeOrLatest": "Beobachtung zu Jiras aktiver oder letzter Aufgabe",
  "chat.jira.jobs.taskSelectionUnknown": "Die Aufgabenauswahl wurde nicht angegeben.",
  "chat.jira.jobs.selectedTaskId": "Angefragte Aufgaben-ID",
  "chat.jira.jobs.nativeProgress": "Nativer Fortschrittswert",
  "chat.jira.jobs.progressUnknown": "Der native Fortschrittswert wurde nicht angegeben.",
  "chat.jira.jobs.successTrue": "Natives Erfolgsflag: wahr",
  "chat.jira.jobs.successFalse":
    "Natives Erfolgsflag: falsch; daraus allein folgt kein Fehlschlag der Aufgabe.",
  "chat.jira.jobs.successUnknown": "Natives Erfolgsflag: unbekannt",
  "chat.jira.jobs.subtask": "Gemeldete Teilaufgabe",
  "chat.jira.jobs.type": "Gemeldeter Aufgabentyp",
  "chat.jira.jobs.submittedTime": "Gemeldeter Einreichungszeitpunkt",
  "chat.jira.jobs.requestTime": "Gemeldeter Anfragezeitpunkt",
  "chat.jira.jobs.startTime": "Gemeldeter Startzeitpunkt",
  "chat.jira.jobs.finishTime": "Gemeldeter Endzeitpunkt",
  "chat.jira.jobs.completionTime": "Gemeldeter Abschlusszeitpunkt",
  "chat.jira.jobs.requestId": "Reindexierungsanfrage-ID",
  "chat.jira.jobs.status": "Gemeldeter Anfragestatus",
  "chat.jira.jobs.statusUnknown": "Der Anfragestatus wurde nicht angegeben.",
  "chat.jira.jobs.returnedTotal": "Von Jira zurückgegebene Beobachtungen",
  "chat.jira.jobs.totalUnknown": "Die Anzahl zurückgegebener Beobachtungen wurde nicht angegeben.",
  "chat.jira.jobs.selectedIds": "Angefragte Reindexierungs-IDs",
  "chat.jira.jobs.selectedCount": "Anzahl angefragter Reindexierungs-IDs",
  "chat.jira.jobs.unreturnedIds": "Von Jira nicht zurückgegebene angefragte IDs",
  "chat.jira.jobs.unreturnedCount": "Anzahl nicht zurückgegebener angefragter IDs",
  "chat.jira.jobs.selectedScope":
    "Dieses Ergebnis betrifft nur die angefragten Reindexierungs-IDs.",
  "chat.jira.jobs.unreturnedMeaning":
    "Eine nicht zurückgegebene ID belegt weder, dass die Anfrage fehlt, noch dass sie abgeschlossen ist.",
  "chat.jira.jobs.upgradeRunning": "Jira meldet ein laufendes Upgrade.",
  "chat.jira.jobs.noPriorUpgrade": "Jira hat kein früheres Upgrade-Ergebnis zurückgegeben.",
  "chat.jira.jobs.upgradeOutcome": "Gemeldetes Upgrade-Ergebnis",
  "chat.jira.jobs.upgradeOutcomeUnknown": "Das Upgrade-Ergebnis wurde nicht angegeben.",
  "chat.jira.jobs.nativeDuration": "Nativer Dauerwert",
  "chat.jira.jobs.durationUnitsUnknown":
    "Die Einheit der Dauer wurde nicht bestimmt; der native Wert bleibt unverändert.",
  "chat.jira.jobs.durationUnknown": "Der Dauerwert wurde nicht angegeben.",
  "chat.jira.jobs.remoteSnapshotPath": "Gemeldeter Snapshot-Pfad auf dem Server",
  "chat.jira.jobs.snapshotTimestamp": "Nativer Snapshot-Zeitstempel, unverändert",
  "chat.jira.jobs.snapshotTimeUnknown": "Der Snapshot-Zeitstempel wurde nicht angegeben.",
  "chat.jira.jobs.remotePathOnly":
    "Dies ist vom Server gemeldeter Pfadtext. Es wurde keine Snapshot-Datei geöffnet oder heruntergeladen.",
  "chat.jira.jobs.appMonitoring": "Beobachtung zur Anwendungsüberwachung",
  "chat.jira.jobs.ipdMonitoring": "Beobachtung zur Produktdiagnose",
  "chat.jira.jobs.monitoringEnabled": "Natives Überwachungsflag: wahr",
  "chat.jira.jobs.monitoringDisabled": "Natives Überwachungsflag: falsch",
  "chat.jira.jobs.monitoringUnknown": "Natives Überwachungsflag: unbekannt",
  "chat.jira.jobs.metricDescriptionOnly":
    "Zurückgegebene Metrikbeschreibungen belegen keine aktuellen Messwerte und keinen Gesamtzustand.",
  "chat.jira.jobs.metricsEmpty": "Jira hat eine leere Metrikbeschreibung zurückgegeben.",
  "chat.jira.jobs.metricsUnknown": "Die Metrikbeschreibung wurde nicht angegeben.",
  "chat.jira.viewSettings.enabled": "Gemeldetes Aktivierungsflag: wahr",
  "chat.jira.viewSettings.disabled": "Gemeldetes Aktivierungsflag: falsch",
  "chat.jira.viewSettings.enabledUnknown": "Aktivierungsflag: unbekannt",
  "chat.jira.viewSettings.connectedUser": "Einstellungen des verbundenen Jira-Kontos",
  "chat.jira.viewSettings.scopeUnknown":
    "Der Geltungsbereich der Einstellungen wurde nicht bereitgestellt.",
  "chat.jira.viewSettings.observation":
    "Dies sind gelieferte Jira-Einstellungen. Keine Jira- oder Keiko-Einstellung wurde geändert.",
  "chat.jira.viewSettings.systemLayout": "Beobachtetes Systemspaltenlayout",
  "chat.jira.viewSettings.currentUserLayout": "Beobachtetes Spaltenlayout des verbundenen Kontos",
  "chat.jira.viewSettings.namedUserLayout": "Beobachtetes Layout des angefragten Jira-Benutzers",
  "chat.jira.viewSettings.filterLayout": "Beobachtetes Layout des angefragten Jira-Filters",
  "chat.jira.viewSettings.headingKey": "Nativer Spaltenüberschrift-Schlüssel",
  "chat.jira.viewSettings.position": "Native Spaltenposition",
  "chat.jira.viewSettings.columnsUnknown": "Die Spaltenliste wurde nicht bereitgestellt.",
  "chat.jira.viewSettings.requestedUser": "Angefragter Jira-Benutzer",
  "chat.jira.viewSettings.requestedFilter": "Angefragte Filter-ID",
  "chat.jira.viewSettings.nativeLayoutMode": "Nativer Layoutmodus",
  "chat.jira.viewSettings.layoutObservation":
    "Gelieferte Spalten behalten ihre native Reihenfolge. Dieses Layout belegt weder Pflichtfelder noch Bearbeitungsrechte oder die Layoutauswahl anderer Kontexte.",
  "atlassianConnectors.action.jira.cluster-nodes": "Beobachtungen zu Jira-Clusterknoten lesen",
  "atlassianConnectors.action.jira.cluster-upgrade-state": "Jira-Cluster-Upgradestatus lesen",
  "atlassianConnectors.action.jira.index-snapshot-status": "Jira-Index-Snapshotstatus lesen",
  "atlassianConnectors.action.jira.index-summary": "Jira-Indexübersicht lesen",
  "chat.jira.maintenance.observation":
    "Dies sind von Jira gemeldete Beobachtungen. Kein Wartungsauftrag wurde gestartet; sie belegen keine Gesamtverfügbarkeit.",
  "chat.jira.maintenance.nodeId": "Knoten-ID",
  "chat.jira.maintenance.state": "Gemeldeter Zustand",
  "chat.jira.maintenance.stateUnknown": "Der Zustand wurde nicht bereitgestellt.",
  "chat.jira.maintenance.version": "Gemeldete Version",
  "chat.jira.maintenance.build": "Gemeldete Buildnummer",
  "chat.jira.maintenance.stateTimestamp": "Nativer Zustandswechsel-Zeitstempel, unverändert",
  "chat.jira.maintenance.stateTimestampUnknown":
    "Der Zeitstempel des Zustandswechsels wurde nicht bereitgestellt.",
  "chat.jira.maintenance.alive": "Natives Alive-Flag: wahr",
  "chat.jira.maintenance.notAlive": "Natives Alive-Flag: falsch",
  "chat.jira.maintenance.aliveUnknown": "Natives Alive-Flag: unbekannt",
  "chat.jira.maintenance.snapshotRunning": "Snapshot-Laufflag: wahr",
  "chat.jira.maintenance.snapshotNotRunning": "Snapshot-Laufflag: falsch",
  "chat.jira.maintenance.snapshotUnknown": "Snapshot-Laufflag: unbekannt",
  "chat.jira.maintenance.archiveCount": "Gemeldete Archivanzahl",
  "chat.jira.maintenance.databaseCount": "Gemeldete Datenbankanzahl",
  "chat.jira.maintenance.indexCount": "Gemeldete Indexanzahl",
  "chat.jira.maintenance.indexCountsScope":
    "Diese nativen Zählwerte beschreiben getrennte Bestände. Weder Indexvollständigkeit noch Replikationsverzögerung wurden berechnet.",
  "chat.jira.maintenance.indexReadable": "Natives Indexlesbarkeits-Flag: wahr",
  "chat.jira.maintenance.indexUnreadable": "Natives Indexlesbarkeits-Flag: falsch",
  "chat.jira.maintenance.indexReadableUnknown": "Natives Indexlesbarkeits-Flag: unbekannt",
  "chat.jira.maintenance.countsUnknown":
    "Einige native Indexzählwerte wurden nicht bereitgestellt.",
  "chat.jira.maintenance.databaseUpdated": "Gemeldete Datenbank-Aktualisierungszeit",
  "chat.jira.maintenance.indexUpdated": "Gemeldete Index-Aktualisierungszeit",
  "chat.jira.maintenance.indexTimesUnknown":
    "Einige Index-Aktualisierungszeiten wurden nicht bereitgestellt.",
  "chat.jira.maintenance.consumedId": "ID der zuletzt verarbeiteten Operation",
  "chat.jira.maintenance.queuedId": "ID der zuletzt eingereihten Operation",
  "chat.jira.maintenance.consumedReplication": "Replikationszeit der verarbeiteten Operation",
  "chat.jira.maintenance.queuedReplication": "Replikationszeit der eingereihten Operation",
  "chat.jira.maintenance.consumedJournal": "Journal-Schreibzeit der verarbeiteten Operation",
  "chat.jira.maintenance.queuedJournal": "Journal-Schreibzeit der eingereihten Operation",
  "chat.jira.maintenance.queueSize": "Gemeldete Warteschlangengröße",
  "chat.jira.maintenance.queueSizeUnknown": "Die Warteschlangengröße wurde nicht bereitgestellt.",
  "chat.jira.maintenance.externalReplay": "Beobachtung zur externen Plattformindex-Wiedergabe",
  "chat.jira.maintenance.replicationQueue": "Beobachtung zur Replikationswarteschlange",
  "chat.jira.maintenance.consumedUnknown":
    "Die zuletzt verarbeitete Operation wurde nicht bereitgestellt.",
  "chat.jira.maintenance.queuedUnknown":
    "Die zuletzt eingereihte Operation wurde nicht bereitgestellt.",
  "chat.jira.maintenance.consumedTimeUnknown":
    "Der Zeitstempel der verarbeiteten Operation wurde nicht bereitgestellt.",
  "chat.jira.maintenance.queuedTimeUnknown":
    "Der Zeitstempel der eingereihten Operation wurde nicht bereitgestellt.",
  "chat.jira.maintenance.replayUnknown":
    "Beobachtungen zur externen Plattformindex-Wiedergabe wurden nicht bereitgestellt.",
  "chat.jira.maintenance.queuesUnknown":
    "Beobachtungen zu Replikationswarteschlangen wurden nicht bereitgestellt.",
  "chat.jira.maintenance.replayReturned": "Gelieferte Beobachtungen zur externen Wiedergabe",
  "chat.jira.maintenance.queuesReturned": "Gelieferte Replikationswarteschlangen-Beobachtungen",
  "chat.jira.maintenance.reportTime": "Native Berichtszeit, unverändert",
  "chat.jira.maintenance.reportTimeUnknown": "Die Berichtszeit wurde nicht bereitgestellt.",
  "chat.jira.maintenance.issueIndexUnknown":
    "Beobachtungen zum Vorgangsindex wurden nicht bereitgestellt.",
  "atlassianConnectors.action.jira.jmx-metrics-exposed":
    "Jira-Bereitstellung von JMX-Metriken lesen",
  "atlassianConnectors.action.jira.search-max-aggregation-buckets":
    "Jira-Grenze für Suchaggregations-Buckets lesen",
  "atlassianConnectors.action.jira.search-max-result-window":
    "Jira-Grenze für Suchergebnisfenster lesen",
  "chat.jira.runtimeSettings.exposureObservation":
    "Dies ist Jiras gemeldete Einstellung zur Bereitstellung von JMX-Metriken. Keine Monitoring-Einstellung wurde geändert.",
  "chat.jira.runtimeSettings.exposed": "JMX-Metriken laut Jira bereitgestellt",
  "chat.jira.runtimeSettings.notExposed": "JMX-Metriken laut Jira nicht bereitgestellt",
  "chat.jira.runtimeSettings.exposureUnknown": "Die Bereitstellung von JMX-Metriken ist unbekannt.",
  "chat.jira.runtimeSettings.limitObservation":
    "Diese native Grenze wird unverändert angezeigt, auch bei null oder negativen Werten. Ihre Bedeutung wird nicht abgeleitet; Keikos Suchbudgets und Berechtigungen bleiben getrennt.",
  "chat.jira.runtimeSettings.limitUnknown":
    "Die native Suchgrenze wurde nicht in lesbarer Form bereitgestellt.",
  "chat.jira.runtimeSettings.aggregationLimit": "Gemeldete maximale Aggregations-Buckets",
  "chat.jira.runtimeSettings.resultWindowLimit": "Gemeldetes maximales Ergebnisfenster",
  "atlassianConnectors.action.jira.screens": "Jira-Masken lesen",
  "atlassianConnectors.action.jira.workflows": "Jira-Workflows lesen",
  "atlassianConnectors.action.jira.custom-fields": "Konfiguration eigener Jira-Felder lesen",
  "atlassianConnectors.action.jira.custom-field-options": "Optionen eigener Jira-Felder lesen",
  "atlassianConnectors.action.jira.terminology": "Jira-Terminologie lesen",
  "atlassianConnectors.action.jira.terminology-entry": "Jira-Terminologieeintrag lesen",
  "atlassianConnectors.action.jira.read-only-mode": "Jira-Einstellungen zum Nur-Lese-Modus lesen",
  "chat.jira.adminMetadata.configurationOnly":
    "Dies sind beobachtete Konfigurationsangaben. Sie belegen weder eine Bearbeitungsberechtigung noch die Durchsetzung einer Regel.",
  "chat.jira.adminMetadata.fieldType": "Gemeldeter Feldtyp",
  "chat.jira.adminMetadata.searcherKey": "Sucher-Schlüssel",
  "chat.jira.adminMetadata.lastValueUpdate": "Gemeldete letzte Wertänderung",
  "chat.jira.adminMetadata.issuesWithValue": "Gemeldete Vorgänge mit Wert",
  "chat.jira.adminMetadata.projectsCount": "Gemeldete Projektanzahl",
  "chat.jira.adminMetadata.screensCount": "Gemeldete Maskenanzahl",
  "chat.jira.adminMetadata.countsUnknown":
    "Einige Konfigurationszählwerte wurden nicht bereitgestellt.",
  "chat.jira.adminMetadata.allProjects": "Gemeldeter Geltungsbereich: alle Projekte",
  "chat.jira.adminMetadata.selectedProjects": "Gemeldeter Geltungsbereich: ausgewählte Projekte",
  "chat.jira.adminMetadata.projectScopeUnknown": "Projektgeltungsbereich: unbekannt",
  "chat.jira.adminMetadata.locked": "Gemeldetes Sperrflag: wahr",
  "chat.jira.adminMetadata.notLocked": "Gemeldetes Sperrflag: falsch",
  "chat.jira.adminMetadata.lockUnknown": "Sperrflag: unbekannt",
  "chat.jira.adminMetadata.managed": "Gemeldetes Verwaltungsflag: wahr",
  "chat.jira.adminMetadata.notManaged": "Gemeldetes Verwaltungsflag: falsch",
  "chat.jira.adminMetadata.managementUnknown": "Verwaltungsflag: unbekannt",
  "chat.jira.adminMetadata.trusted": "Gemeldetes Vertrauensflag: wahr",
  "chat.jira.adminMetadata.notTrusted": "Gemeldetes Vertrauensflag: falsch",
  "chat.jira.adminMetadata.trustUnknown": "Vertrauensflag: unbekannt",
  "chat.jira.adminMetadata.projectIds": "Gemeldete Projekt-IDs",
  "chat.jira.adminMetadata.projectIdsCount": "Gelieferte Projekt-IDs",
  "chat.jira.adminMetadata.projectIdsUnknown": "Projekt-IDs wurden nicht bereitgestellt.",
  "chat.jira.adminMetadata.issueTypeIdsUnknown": "Vorgangstyp-IDs wurden nicht bereitgestellt.",
  "chat.jira.adminMetadata.originalName": "Ursprünglicher Begriff",
  "chat.jira.adminMetadata.originalPlural": "Ursprüngliche Mehrzahl",
  "chat.jira.adminMetadata.newName": "Konfigurierter Begriff",
  "chat.jira.adminMetadata.newPlural": "Konfigurierte Mehrzahl",
  "chat.jira.adminMetadata.defaultTerminology": "Standardterminologie gemeldet",
  "chat.jira.adminMetadata.customTerminology": "Eigene Terminologie gemeldet",
  "chat.jira.adminMetadata.terminologyDefaultUnknown": "Standardterminologie-Flag: unbekannt",
  "chat.jira.adminMetadata.terminologyUnknown":
    "Einige konfigurierte Begriffe wurden nicht bereitgestellt.",
  "chat.jira.adminMetadata.readOnlyObservation":
    "Dies ist die von Jira gemeldete Nur-Lese-Konfiguration, keine Bestätigung, dass eine bestimmte Aktion gesperrt oder erlaubt ist.",
  "chat.jira.adminMetadata.readOnlyEnabled": "Nur-Lese-Einstellung: aktiviert",
  "chat.jira.adminMetadata.readOnlyDisabled": "Nur-Lese-Einstellung: deaktiviert",
  "chat.jira.adminMetadata.readOnlyUnknown": "Nur-Lese-Einstellung: unbekannt",
  "chat.jira.adminMetadata.readOnlyMessage": "Gemeldete Nachricht",
  "chat.jira.adminMetadata.readOnlyEnd": "Gemeldete Endzeit, unverändert",
  "chat.jira.adminMetadata.readOnlyZone": "Gemeldete Zeitzone",
  "chat.jira.adminMetadata.emptyMessage": "Jira lieferte eine leere Nachricht.",
  "chat.jira.adminMetadata.emptyEnd": "Jira lieferte eine leere Endzeit.",
  "chat.jira.adminMetadata.emptyZone": "Jira lieferte eine leere Zeitzone.",
  "chat.jira.adminMetadata.optionPage": "Optionsseite",
  "chat.jira.adminMetadata.allOptionContexts": "Optionen für alle Feldkontexte angefragt",
  "chat.jira.adminMetadata.nativeOptionContext": "Optionen für Jiras native Kontextauswahl",
  "chat.jira.adminMetadata.optionScopeUnknown": "Optionskontext: unbekannt",
  "chat.jira.adminMetadata.optionScopeOnly":
    "Diese Optionen belegen keine Bearbeitungsberechtigung. Ein leeres Ergebnis kann auf einen fehlenden oder mehrdeutigen Kontext zurückgehen.",
  "chat.jira.adminMetadata.deletable": "Gemeldetes Löschbarkeitsflag: wahr",
  "chat.jira.adminMetadata.notDeletable": "Gemeldetes Löschbarkeitsflag: falsch",
  "chat.jira.adminMetadata.deletableUnknown": "Löschbarkeitsflag: unbekannt",
  "chat.jira.adminMetadata.workflowModified": "Gemeldetes Workflow-Änderungsdatum",
  "chat.jira.adminMetadata.workflowSteps": "Gemeldete Workflow-Schritte",
  "chat.jira.adminMetadata.workflowStepsUnknown":
    "Die Anzahl der Workflow-Schritte wurde nicht bereitgestellt.",
  "chat.jira.adminMetadata.defaultWorkflow": "Gemeldeter Standardworkflow: wahr",
  "chat.jira.adminMetadata.notDefaultWorkflow": "Gemeldeter Standardworkflow: falsch",
  "chat.jira.adminMetadata.defaultWorkflowUnknown": "Standardworkflow-Flag: unbekannt",
  "atlassianConnectors.action.jira.board-epicless-issues":
    "Sichtbare Board-Vorgänge ohne Epic lesen",
  "atlassianConnectors.action.jira.board-epic-issues": "Sichtbare Epic-Vorgänge im Board lesen",
  "atlassianConnectors.action.jira.board-sprint-issues": "Sichtbare Sprint-Vorgänge im Board lesen",
  "atlassianConnectors.action.jira.epicless-issues": "Sichtbare Vorgänge ohne Epic lesen",
  "atlassianConnectors.action.jira.board-projects": "Sichtbare Board-Projekte lesen",
  "atlassianConnectors.action.jira.board-versions": "Sichtbare Board-Versionen lesen",
  "atlassianConnectors.action.jira.board-refined-velocity":
    "Board-Einstellung zur verfeinerten Velocity lesen",
  "atlassianConnectors.action.jira.agile-issue": "Jira-Software-Vorgang lesen",
  "atlassianConnectors.action.jira.issue-estimation": "Vorgangsschätzung im Board-Kontext lesen",
  "chat.jira.agileContext.visibleBoardIssues": "Sichtbare Vorgänge im angefragten Board-Kontext",
  "chat.jira.agileContext.visibleEpiclessIssues": "Sichtbare Vorgänge ohne Epic",
  "chat.jira.agileContext.visibleBoardProjects": "Für dieses Board gelieferte sichtbare Projekte",
  "chat.jira.agileContext.visibleBoardVersions": "Für dieses Board gelieferte sichtbare Versionen",
  "chat.jira.agileContext.visibleOnly":
    "Ergebnisse und Zählwerte beziehen sich auf den Bestand, den Jira diesem Konto sichtbar gemacht hat. Ein leeres Ergebnis belegt nicht, dass keine weiteren Ressourcen existieren.",
  "chat.jira.agileContext.epicId": "Epic-ID",
  "chat.jira.agileContext.issueId": "Vorgangs-ID",
  "chat.jira.agileContext.estimate": "Beobachteter Schätzwert",
  "chat.jira.agileContext.estimateUnknown": "Der Schätzwert wurde nicht bereitgestellt.",
  "chat.jira.agileContext.estimateBlank":
    "Jira lieferte einen leeren oder nur aus Leerzeichen bestehenden Schätztext.",
  "chat.jira.agileContext.estimateUnitUnknown":
    "Die Schätzeinheit ist unbekannt. Dieser Wert wurde nicht in Zeit oder Story Points umgerechnet.",
  "chat.jira.agileContext.refinedEnabled": "Verfeinerte Velocity: aktiviert",
  "chat.jira.agileContext.refinedDisabled": "Verfeinerte Velocity: deaktiviert",
  "chat.jira.agileContext.refinedUnknown": "Verfeinerte Velocity: unbekannt",
  "atlassianConnectors.action.jira.jql-suggestions": "Jira-Wertvorschläge für JQL lesen",
  "chat.jira.jql.visibleFields": "Sichtbare JQL-Feldmetadaten",
  "chat.jira.jql.visibleFunctions": "Sichtbare JQL-Funktionsmetadaten",
  "chat.jira.jql.reservedWords": "Reservierte JQL-Wörter",
  "chat.jira.jql.nativeSuggestions": "Native JQL-Wertvorschläge",
  "chat.jira.jql.scopeUnknown": "Der Geltungsbereich der Metadaten wurde nicht bereitgestellt.",
  "chat.jira.jql.discoveryOnly":
    "Dies sind von Jira gelieferte Metadateneinträge. Zählwerte beziehen sich auf diese Einträge, nicht auf Vorgänge; eine JQL-Validierung oder Berechtigungsprüfung wurde nicht durchgeführt.",
  "chat.jira.jql.types": "Gemeldete Typen",
  "chat.jira.jql.typeCount": "Gelieferte Typangaben",
  "chat.jira.jql.typesUnknown": "Typmetadaten wurden nicht bereitgestellt.",
  "chat.jira.jql.operators": "Gemeldete Operatoren",
  "chat.jira.jql.operatorCount": "Gelieferte Operatorangaben",
  "chat.jira.jql.operatorsUnknown": "Operatormetadaten wurden nicht bereitgestellt.",
  "chat.jira.jql.customFieldIdentifier": "Kennung des benutzerdefinierten Felds",
  "chat.jira.jql.autoTrue": "Natives Auto-Flag: wahr",
  "chat.jira.jql.autoFalse": "Natives Auto-Flag: falsch",
  "chat.jira.jql.autoUnknown": "Natives Auto-Flag: unbekannt",
  "chat.jira.jql.fieldName": "Angefordertes Feld",
  "chat.jira.jql.fieldPrefix": "Präfix des Feldwerts",
  "chat.jira.jql.predicateName": "Angefordertes Prädikat",
  "chat.jira.jql.predicatePrefix": "Präfix des Prädikatwerts",
  "chat.jira.jql.emptyFieldPrefix": "Leeres Feldwertpräfix",
  "chat.jira.jql.emptyPredicatePrefix": "Leeres Prädikatwertpräfix",
  "chat.jira.fact.reviewedComment": "Geprüfter Kommentartext",
  "chat.jira.fact.reviewedEmptyText": "Der geprüfte Text ist leer",
  "chat.jira.fact.visibility": "Sichtbarkeit",
  "chat.jira.fact.unrestrictedVisibility": "Keine Gruppen- oder Rollenbeschränkung",
  "chat.jira.fact.remainingEstimate": "Restaufwand",
  "chat.jira.fact.preserveRemainingEstimate": "Unverändert lassen",
  "atlassianConnectors.action.delete-issue-comment": "Jira-Kommentar löschen",
  "atlassianConnectors.action.delete-attachment": "Jira-Anhang löschen",
  "atlassianConnectors.action.delete-worklog": "Jira-Arbeitsprotokoll löschen",
  "atlassianConnectors.action.create-screen-tab": "Jira-Masken-Tab erstellen",
  "atlassianConnectors.action.rename-screen-tab": "Jira-Masken-Tab umbenennen",
  "atlassianConnectors.action.delete-screen-tab": "Jira-Masken-Tab löschen",
  "chat.jira.screenTabs.expectedScreenName": "Geprüfter Maskenname",
  "chat.jira.screenTabs.expectedName": "Geprüfter aktueller Tab-Name",
  "chat.jira.screenTabs.newName": "Neuer Tab-Name",
  "chat.jira.screenTabs.expectedFieldIds": "Geprüfte Feld-IDs in ihrer genauen Reihenfolge",
  "chat.jira.screenTabs.reviewedEmptyFields": "Der geprüfte Tab enthält keine Felder.",
  "chat.jira.screenTabs.created": "Der neue Tab wurde auf der ausgewählten Maske bestätigt.",
  "chat.jira.screenTabs.renamed":
    "Der neue Name des Tabs wurde auf der ausgewählten Maske bestätigt.",
  "chat.jira.screenTabs.deleted":
    "Das Fehlen des Tabs wurde auf der ausgewählten Maske bestätigt; ein weiterer Tab bleibt bestehen.",
  "chat.jira.screenTabs.tabUnconfirmed":
    "Es wurde keine Tab-Identität bestätigt. Die Masken-ID allein bestätigt keinen erstellten Tab.",
  "atlassianConnectors.action.jira.issue-picker": "Jira-Vorgangsvorschläge lesen",
  "atlassianConnectors.action.jira.pinned-comments": "Angeheftete Jira-Kommentare lesen",
  "atlassianConnectors.action.jira.subtasks": "Jira-Unteraufgaben lesen",
  "atlassianConnectors.action.jira.subtask-move-availability":
    "Verfügbarkeit der Jira-Unteraufgabenreihenfolge lesen",
  "atlassianConnectors.action.jira.remote-links": "Metadaten externer Jira-Verknüpfungen lesen",
  "atlassianConnectors.action.jira.remote-link": "Metadaten einer externen Jira-Verknüpfung lesen",
  "chat.jira.issueContext.globalId": "Globale ID der externen Verknüpfung",
  "chat.jira.issueContext.applicationName": "Anwendungsname",
  "chat.jira.issueContext.applicationType": "Anwendungstyp",
  "chat.jira.issueContext.relationship": "Beobachtete Beziehung",
  "chat.jira.issueContext.linkObservation":
    "Beobachtete Metadaten einer externen Verknüpfung. Es wurde kein Ziel geöffnet und keine Beziehung erstellt.",
  "chat.jira.issueContext.resolved": "Nativer Erledigt-Status: wahr",
  "chat.jira.issueContext.notResolved": "Nativer Erledigt-Status: falsch",
  "chat.jira.issueContext.resolvedUnknown": "Der native Erledigt-Status wurde nicht geliefert.",
  "chat.jira.issueContext.linksUnknown": "Die Liste externer Verknüpfungen wurde nicht geliefert.",
  "chat.jira.issueContext.linksEmpty": "Die gelieferte Liste externer Verknüpfungen ist leer.",
  "chat.jira.issueContext.reorderScope":
    "Diese Beobachtung betrifft die Reihenfolge von Unteraufgaben desselben übergeordneten Vorgangs. Sie berechtigt weder zum Wechsel des übergeordneten Vorgangs noch zu einer Änderung.",
  "chat.jira.issueContext.reorderAllowed":
    "Jira meldet, dass eine Änderung der Reihenfolge verfügbar ist.",
  "chat.jira.issueContext.reorderUnavailable":
    "Jira meldet, dass eine Änderung der Reihenfolge nicht verfügbar ist.",
  "chat.jira.issueContext.reorderUnknown":
    "Die Verfügbarkeit einer Änderung der Reihenfolge wurde nicht geliefert.",
  "chat.jira.issueContext.pinnedBy": "Angeheftet von",
  "chat.jira.issueContext.pinnedDate": "Natives Anheftdatum",
  "chat.jira.issueContext.pinObservation":
    "Beobachteter angehefteter Kommentar; die Anheftung wurde nicht geändert.",
  "chat.jira.issueContext.suggestionsOnly":
    "Nur Vorgangsvorschläge; es wurde keine Beziehung erstellt.",
  "chat.jira.issueContext.suggestionsScope":
    "Dies sind die von Jira gelieferten Vorschläge, keine vollständige Vorgangsliste und keine Berechtigungserteilung.",
  "chat.jira.issueContext.suggestionsUnknown":
    "Für diesen Abschnitt wurden keine Vorschläge geliefert.",
  "chat.jira.issueContext.suggestionsEmpty": "Der gelieferte Abschnitt enthält keine Vorschläge.",
  "chat.jira.issueContext.sectionsUnknown": "Vorschlagsabschnitte wurden nicht geliefert.",
  "chat.jira.issueContext.sectionsEmpty": "Jira hat keine Vorschlagsabschnitte geliefert.",
  "chat.jira.issueContext.sectionId": "ID des Vorschlagsabschnitts",
  "chat.jira.issueContext.sectionLabel": "Vorschlagsabschnitt",
  "chat.jira.issueContext.subtaskObservation":
    "Beobachtete Unteraufgaben des ausgewählten Vorgangs; weder Zuordnung noch Reihenfolge wurden geändert.",
  "chat.jira.issueContext.collectionUnknown": "Die Sammlung wurde nicht geliefert.",
  "chat.jira.issueContext.collectionEmpty": "Die gelieferte Sammlung ist leer.",
  "atlassianConnectors.action.set-app-monitoring": "Jira-Anwendungsüberwachung ändern",
  "atlassianConnectors.action.set-ipd-monitoring": "Jira-Überwachung der Produktdiagnostik ändern",
  "atlassianConnectors.action.start-jmx-metrics": "Jira-JMX-Metrikbereitstellung aktivieren",
  "atlassianConnectors.action.stop-jmx-metrics": "Jira-JMX-Metrikbereitstellung deaktivieren",
  "chat.jira.monitoring.reviewedState": "Geprüfter aktueller Aktivierungszustand",
  "chat.jira.monitoring.requestedState": "Angeforderter Aktivierungszustand",
  "chat.jira.monitoring.enabled": "Aktiviert",
  "chat.jira.monitoring.disabled": "Deaktiviert",
  "chat.jira.monitoring.scope": "Geltungsbereich dieser Änderung",
  "chat.jira.monitoring.instanceScope":
    "Die angeforderte Änderung betrifft diese Überwachungseinstellung der Jira-Instanz. Es werden keine Metriken abgerufen; andere Einstellungen liegen außerhalb ihres Geltungsbereichs.",
  "chat.jira.monitoring.jmxExposure": "JMX-Metrikbereitstellung",
  "chat.jira.monitoring.confirmed":
    "Eine unabhängige Leseabfrage hat den angeforderten Überwachungszustand bestätigt.",
  "chat.jira.monitoring.observedEnabled": "Bestätigter Zustand: aktiviert",
  "chat.jira.monitoring.observedDisabled": "Bestätigter Zustand: deaktiviert",
  "chat.jira.monitoring.observedNoop":
    "Der geprüfte Zustand entsprach bereits dem angeforderten Zustand; es wurde nichts geschrieben.",
  "chat.jira.monitoring.targetUnconfirmed":
    "Der gespeicherte Wert ist nur der angeforderte Zielzustand. Der aktuelle Überwachungszustand wurde nicht bestätigt.",
  "chat.jira.monitoring.targetEnabled": "Angeforderter Zielzustand: aktiviert",
  "chat.jira.monitoring.targetDisabled": "Angeforderter Zielzustand: deaktiviert",
  "chat.jira.monitoring.stateUnknown": "Es wurde kein gültiger Überwachungszustand gespeichert.",
  "atlassianConnectors.action.set-board-property": "Jira-Board-Property setzen",
  "atlassianConnectors.action.delete-board-property": "Jira-Board-Property löschen",
  "atlassianConnectors.action.set-sprint-property": "Jira-Sprint-Property setzen",
  "atlassianConnectors.action.delete-sprint-property": "Jira-Sprint-Property löschen",
  "atlassianConnectors.action.set-comment-property": "Jira-Kommentar-Property setzen",
  "atlassianConnectors.action.delete-comment-property": "Jira-Kommentar-Property löschen",
  "atlassianConnectors.action.set-dashboard-item-property":
    "Jira-Dashboard-Element-Property setzen",
  "atlassianConnectors.action.delete-dashboard-item-property":
    "Jira-Dashboard-Element-Property löschen",
  "atlassianConnectors.action.set-issue-property": "Jira-Vorgangs-Property setzen",
  "atlassianConnectors.action.delete-issue-property": "Jira-Vorgangs-Property löschen",
  "atlassianConnectors.action.set-issue-type-property": "Jira-Vorgangstyp-Property setzen",
  "atlassianConnectors.action.delete-issue-type-property": "Jira-Vorgangstyp-Property löschen",
  "atlassianConnectors.action.set-project-property": "Jira-Projekt-Property setzen",
  "atlassianConnectors.action.delete-project-property": "Jira-Projekt-Property löschen",
  "atlassianConnectors.action.set-user-property": "Jira-Benutzer-Property setzen",
  "atlassianConnectors.action.delete-user-property": "Jira-Benutzer-Property löschen",
  "chat.jira.propertyMutation.issueSelection": "Ausgewählte Vorgangs-ID oder Vorgangsschlüssel",
  "chat.jira.propertyMutation.node": "Werttyp und Position",
  "chat.jira.propertyMutation.reviewedValue": "Geprüfter bestehender Property-Wert",
  "chat.jira.propertyMutation.requestedValue": "Angeforderter neuer Property-Wert",
  "chat.jira.propertyMutation.reviewedAbsence": "Geprüfte Abwesenheit",
  "chat.jira.propertyMutation.absenceExpected":
    "Die Property wurde als nicht vorhanden geprüft. Dies bedeutet weder JSON-null noch einen leeren Wert.",
  "chat.jira.propertyMutation.null": "Wert: JSON-null",
  "chat.jira.propertyMutation.emptyText": "Wert: leerer Text",
  "chat.jira.propertyMutation.emptyObject": "Wert: leeres Objekt",
  "chat.jira.propertyMutation.emptyArray": "Wert: leeres Array",
  "chat.jira.propertyMutation.true": "Wahrheitswert: wahr",
  "chat.jira.propertyMutation.false": "Wahrheitswert: falsch",
  "chat.jira.propertyMutation.confirmedPresent":
    "Die Property und ihr angeforderter Wert wurden an der ausgewählten Entität unabhängig bestätigt.",
  "chat.jira.propertyMutation.confirmedAbsent":
    "Die Abwesenheit der Property wurde an der ausgewählten Entität unabhängig bestätigt.",
  "chat.jira.propertyMutation.alreadyPresent":
    "Die geprüfte Property hatte bereits den angeforderten Wert; es wurde nichts geschrieben.",
  "chat.jira.propertyMutation.alreadyAbsent":
    "Die geprüfte Property war bereits nicht vorhanden; es wurde nichts geschrieben.",
  "chat.jira.propertyMutation.targetUnconfirmed":
    "Nur der angeforderte Property-Zustand ist gespeichert. Der aktuell gespeicherte Zustand wurde nicht bestätigt.",
  "chat.jira.propertyMutation.requestedPresent":
    "Angeforderter Zielzustand: Property mit neuem Wert vorhanden",
  "chat.jira.propertyMutation.requestedAbsent":
    "Angeforderter Zielzustand: Property nicht vorhanden",
  "chat.jira.propertyMutation.presenceUnknown":
    "Es wurde keine gültige Bestätigung des Property-Zustands gespeichert.",
  "chat.jira.fact.dashboardId": "Dashboard-ID",
  "chat.jira.fact.sharePermissionId": "Freigabeeintrag-ID",
  "chat.jira.fact.shareType": "Freigabetyp",
  "chat.jira.fact.groupName": "Gruppe",
  "chat.jira.fact.roleId": "Rollen-ID",
  "chat.jira.fact.roleName": "Rolle",
  "chat.jira.fact.userName": "Benutzername",
  "chat.jira.fact.userKey": "Benutzerschlüssel",
  "chat.jira.fact.applicationRoleKey": "Anwendungsrollenschlüssel",
  "chat.jira.fact.roleGroups": "Gruppen mit dieser Anwendungsrolle",
  "chat.jira.fact.roleGroupCount": "Gruppenanzahl",
  "chat.jira.fact.roleDefaultGroups": "Standardgruppen",
  "chat.jira.fact.roleDefaultGroupCount": "Anzahl der Standardgruppen",
  "chat.jira.fact.roleSeats": "Von Jira gemeldete Platzgrenze",
  "chat.jira.fact.roleRemainingSeats": "Von Jira gemeldete verbleibende Plätze",
  "chat.jira.fact.roleUserCount": "Von Jira gemeldete Benutzeranzahl",
  "chat.jira.directory.roleDefined": "Rolle ist definiert",
  "chat.jira.directory.roleNotDefined": "Rolle ist nicht definiert",
  "chat.jira.directory.unlimitedSeats": "Unbegrenzte Plätze",
  "chat.jira.directory.limitedSeats": "Begrenzte Plätze",
  "chat.jira.directory.platformRole": "Plattformrolle",
  "chat.jira.directory.notPlatformRole": "Keine Plattformrolle",
  "chat.jira.directory.defaultOnCreation": "Für neue Benutzer standardmäßig ausgewählt",
  "chat.jira.directory.notDefaultOnCreation": "Für neue Benutzer nicht standardmäßig ausgewählt",
  "chat.jira.directory.activityUnknown": "Kontoaktivität wurde nicht angegeben",
  "chat.jira.directory.userDeleted": "Konto ist gelöscht",
  "chat.jira.directory.userNotDeleted": "Konto ist nicht gelöscht",
  "chat.jira.directory.deletionUnknown": "Löschstatus des Kontos wurde nicht angegeben",
  "chat.jira.directory.includesSubgroups": "Mitglieder von Untergruppen sind eingeschlossen.",
  "chat.jira.directory.searchWindow":
    "Diese Suche umfasst höchstens die ersten 100 passenden Benutzer. Sie ist kein vollständiges Benutzerverzeichnis.",
  "chat.jira.directory.lastPage":
    "Dies ist die letzte Seite dieser Verzeichnisabfrage. Etwaige frühere Seiten werden hier nicht angezeigt.",
  "chat.jira.directory.morePages":
    "Weitere Verzeichnisseiten sind verfügbar. Diese Benutzer gehören nur zur aktuellen Seite.",
  "chat.jira.directory.pageStateUnknown":
    "Jira hat nicht bestätigt, ob weitere Verzeichnisseiten existieren.",
  "chat.jira.directory.pickerTotalUnknown":
    "Jira hat die Gesamtzahl der Treffer nicht angegeben. Diese Vorschläge können unvollständig sein.",
  "chat.jira.directory.pickerPartial":
    "Nur ein Teil der passenden Vorschläge wird angezeigt. Grenze die Suche ein, um weitere Treffer zu finden.",
  "atlassianConnectors.action.jira.user": "Jira-Benutzer lesen",
  "atlassianConnectors.action.jira.users": "Jira-Benutzer suchen",
  "atlassianConnectors.action.jira.user-directory": "Eine Jira-Benutzerverzeichnisseite lesen",
  "atlassianConnectors.action.jira.user-picker": "Jira-Benutzer vorschlagen",
  "atlassianConnectors.action.jira.group-members": "Jira-Gruppenmitglieder lesen",
  "atlassianConnectors.action.jira.groups": "Jira-Gruppen vorschlagen",
  "atlassianConnectors.action.jira.application-roles": "Jira-Anwendungsrollen lesen",
  "atlassianConnectors.action.jira.application-role": "Jira-Anwendungsrolle lesen",
  "chat.jira.fact.userDisplayName": "Anzeigename",
  "chat.jira.fact.avatarId": "Avatar-ID",
  "chat.jira.fact.avatarOwner": "Avatar-Besitzer",
  "chat.jira.fact.mediaType": "Medientyp",
  "chat.jira.fact.sizeBytes": "Größe in Bytes",
  "chat.jira.fact.entryIndex": "Archiveintragsindex",
  "chat.jira.fact.archiveTotal": "Einträge im gesamten Archiv",
  "chat.jira.fact.uploadLimit": "Natives Uploadlimit in Bytes",
  "chat.jira.fact.attachmentMaxBytes": "Verwaltetes Uploadlimit in Bytes",
  "chat.jira.fact.attachmentId": "Anhang-ID",
  "chat.jira.asset.systemAvatar": "Systemavatar",
  "chat.jira.asset.customAvatar": "Benutzerdefinierter Avatar",
  "chat.jira.asset.selected": "Ausgewählt",
  "chat.jira.asset.notSelected": "Nicht ausgewählt",
  "chat.jira.asset.selectionUnknown": "Auswahl unbekannt",
  "chat.jira.asset.archiveComplete":
    "Jira hat die Metadaten aller Archiveinträge geliefert. Die angezeigte Seite kann nur einen Teil enthalten.",
  "chat.jira.asset.archivePartial": "Jira hat nur für einen Teil des Archivs Metadaten geliefert.",
  "chat.jira.asset.archiveCoverageUnknown":
    "Der Gesamtumfang des Archivs ist unbekannt; diese Einträge können unvollständig sein.",
  "chat.jira.asset.attachmentsEnabled": "Anhänge aktiviert",
  "chat.jira.asset.attachmentsDisabled": "Anhänge deaktiviert",
  "atlassianConnectors.action.jira.attachment-settings": "Jira-Anhangseinstellungen lesen",
  "atlassianConnectors.action.jira.attachment": "Jira-Anhangsmetadaten lesen",
  "atlassianConnectors.action.jira.attachment-archive": "Jira-Archiveintragsmetadaten lesen",
  "atlassianConnectors.action.jira.attachment-archive-summary": "Jira-Archivübersicht lesen",
  "atlassianConnectors.action.jira.system-avatars": "Jira-Systemavatar-Metadaten lesen",
  "atlassianConnectors.action.jira.project-avatars": "Jira-Projektavatar-Metadaten lesen",
  "atlassianConnectors.action.jira.user-avatars": "Jira-Benutzeravatar-Metadaten lesen",
  "atlassianConnectors.action.jira.avatars": "Jira-Avatar-Metadaten lesen",
  "chat.jira.fact.clearWorklogComment": "Vorhandenen Kommentar leeren",
  "chat.jira.fact.worklogComment": "Kommentar zur Arbeitszeit",
  "chat.jira.fact.watchCount": "Beobachter insgesamt",
  "chat.jira.fact.voteCount": "Stimmen insgesamt",
  "chat.jira.participation.watching": "Dein Konto beobachtet diesen Vorgang.",
  "chat.jira.participation.notWatching": "Dein Konto beobachtet diesen Vorgang nicht.",
  "chat.jira.participation.watchingUnknown":
    "Der Beobachtungsstatus deines Kontos ist nicht bestätigt.",
  "chat.jira.participation.voted": "Dein Konto hat für diesen Vorgang abgestimmt.",
  "chat.jira.participation.notVoted": "Dein Konto hat für diesen Vorgang nicht abgestimmt.",
  "chat.jira.participation.voteUnknown": "Die Stimme deines Kontos ist nicht bestätigt.",
  "chat.jira.participation.membersPartial":
    "Jira hat die vollständige Mitgliederliste nicht offengelegt. Die Gesamtzahl kann hier nicht angezeigte Personen einschließen.",
  "atlassianConnectors.action.create-worklog": "Arbeitszeit für einen Jira-Vorgang erfassen",
  "atlassianConnectors.action.update-worklog": "Jira-Arbeitszeiteintrag ändern",
  "atlassianConnectors.action.watch-issue": "Jira-Vorgang mit deinem Konto beobachten",
  "atlassianConnectors.action.unwatch-issue": "Jira-Vorgang mit deinem Konto nicht mehr beobachten",
  "atlassianConnectors.action.vote-issue": "Mit deinem Konto für einen Jira-Vorgang abstimmen",
  "atlassianConnectors.action.unvote-issue": "Deine Stimme für einen Jira-Vorgang entfernen",
  "atlassianConnectors.action.jira.watchers": "Beobachter eines Jira-Vorgangs lesen",
  "atlassianConnectors.action.jira.votes": "Stimmen eines Jira-Vorgangs lesen",
  "chat.jira.fact.screenId": "Masken-ID",
  "chat.jira.fact.screenTabId": "Masken-Tab-ID",
  "chat.jira.fact.screenFieldId": "Feld-ID",
  "chat.jira.fact.screenFieldType": "Nativer Feldtyp",
  "chat.jira.fact.requestedSchemeId": "Angefragte Schema-ID",
  "chat.jira.fact.returnedSchemeId": "Zurückgegebene Schema-ID",
  "chat.jira.fact.issueTypeId": "Vorgangstyp-ID",
  "chat.jira.fact.workflow": "Workflow",
  "chat.jira.fact.originalWorkflow": "Ursprünglicher Workflow",
  "chat.jira.fact.defaultWorkflow": "Standardworkflow",
  "chat.jira.fact.originalDefaultWorkflow": "Ursprünglicher Standardworkflow",
  "chat.jira.fact.lastModified": "Zuletzt geändert",
  "chat.jira.fact.defaultIssueType": "Standardvorgangstyp",
  "chat.jira.fact.subtaskTypes": "Unteraufgabentypen",
  "chat.jira.fact.standardTypes": "Standardvorgangstypen",
  "chat.jira.fact.unknownTypeKind": "Vorgangstypen ohne angegebene Art",
  "chat.jira.fact.issueTypeCount": "Gelieferte Vorgangstypen",
  "chat.jira.fact.mappedIssueTypeIds": "Zugeordnete Vorgangstyp-IDs",
  "chat.jira.fact.mappedIssueTypeCount": "Gelieferte zugeordnete Vorgangstypen",
  "chat.jira.administration.showWhenEmpty": "Wird leer angezeigt",
  "chat.jira.administration.hideWhenEmpty": "Wird leer ausgeblendet",
  "chat.jira.administration.defaultMapping": "Standardzuordnung",
  "chat.jira.administration.notDefaultMapping": "Keine Standardzuordnung",
  "chat.jira.administration.draft": "Schemaentwurf",
  "chat.jira.administration.published": "Gespeichertes Schema, kein Entwurf",
  "chat.jira.administration.currentMappingUnknown":
    "Die aktuelle Zuordnung wurde nicht geliefert; die ursprüngliche Zuordnung wird separat angezeigt.",
  "chat.jira.administration.mappingsUnknown":
    "Vorgangstypzuordnungen wurden nicht geliefert; ihr Inhalt ist unbekannt.",
  "atlassianConnectors.action.jira.screen-tabs": "Jira-Masken-Tabs lesen",
  "atlassianConnectors.action.jira.screen-tab-fields": "Felder eines Jira-Masken-Tabs lesen",
  "atlassianConnectors.action.jira.screen-available-fields": "Verfügbare Jira-Maskenfelder lesen",
  "atlassianConnectors.action.jira.issue-type-schemes": "Jira-Vorgangstyp-Schemata lesen",
  "atlassianConnectors.action.jira.issue-type-scheme": "Jira-Vorgangstyp-Schema lesen",
  "atlassianConnectors.action.jira.issue-type-scheme-projects":
    "Projekte eines Jira-Vorgangstyp-Schemas lesen",
  "atlassianConnectors.action.jira.workflow-scheme": "Jira-Workflow-Schema lesen",
  "atlassianConnectors.action.jira.workflow-scheme-draft": "Jira-Workflow-Schemaentwurf lesen",
  "atlassianConnectors.action.jira.workflow-scheme-default":
    "Jira-Standardworkflow-Zuordnung lesen",
  "atlassianConnectors.action.jira.workflow-scheme-draft-default":
    "Jira-Standardworkflow-Zuordnung im Entwurf lesen",
  "atlassianConnectors.action.jira.workflow-scheme-issue-type":
    "Jira-Vorgangstyp-Workflow-Zuordnung lesen",
  "atlassianConnectors.action.jira.workflow-scheme-draft-issue-type":
    "Jira-Vorgangstyp-Workflow-Zuordnung im Entwurf lesen",
  "atlassianConnectors.action.jira.workflow-scheme-workflows": "Jira-Workflow-Zuordnungen lesen",
  "atlassianConnectors.action.jira.workflow-scheme-draft-workflows":
    "Jira-Workflow-Zuordnungen im Entwurf lesen",
  "chat.jira.savedView.scopeGlobal": "Standardfreigabe: global",
  "chat.jira.savedView.scopeAuthenticated": "Standardfreigabe: angemeldete Benutzer",
  "chat.jira.savedView.scopePrivate": "Standardfreigabe: privat",
  "chat.jira.savedView.defaultScopeHelp":
    "Dies ist die Voreinstellung für künftige Filter, nicht der Freigabestatus eines vorhandenen Filters.",
  "chat.jira.savedView.permissionHelp":
    "Dieser konfigurierte Freigabeeintrag weist deine wirksamen Berechtigungen nicht nach.",
  "chat.jira.savedView.editGranted": "Eintrag erlaubt Bearbeiten",
  "chat.jira.savedView.editNotGranted": "Eintrag erlaubt kein Bearbeiten",
  "chat.jira.savedView.viewGranted": "Eintrag erlaubt Anzeigen",
  "chat.jira.savedView.viewNotGranted": "Eintrag erlaubt kein Anzeigen",
  "chat.jira.fact.worklogId": "Arbeitsprotokoll-ID",
  "chat.jira.fact.linkId": "Verknüpfungs-ID",
  "chat.jira.fact.linkTypeId": "Verknüpfungstyp-ID",
  "chat.jira.fact.created": "Erstellt",
  "chat.jira.fact.updated": "Aktualisiert",
  "chat.jira.fact.workStarted": "Arbeitsbeginn",
  "chat.jira.fact.linkInward": "Eingehende Beziehung",
  "chat.jira.fact.linkOutward": "Ausgehende Beziehung",
  "chat.jira.fact.inwardIssue": "Eingehender Vorgang",
  "chat.jira.fact.outwardIssue": "Ausgehender Vorgang",
  "chat.jira.fact.timeSpentSeconds": "Zeitaufwand (Sekunden)",
  "chat.jira.fact.visibleToGroup": "Sichtbar für Gruppe",
  "chat.jira.fact.visibleToRole": "Sichtbar für Rolle",
  "chat.jira.fact.assignee": "Bearbeiter",
  "chat.jira.fact.assigneeCleared": "Geleert (nicht zugewiesen)",
  "chat.jira.fact.file": "Datei",
  "chat.jira.fact.fileName": "Dateiname",
  "chat.jira.fact.distinctFrom": "Trotzdem angelegt neben (gleiche Überschrift)",
  "chat.jira.fact.requirements": "Anforderungen",
  "chat.jira.fact.links": "Verknüpfungen",
  "chat.jira.fact.updates": "Änderungen",
  "chat.jira.fact.updateAdd": "Zu {fieldId} hinzufügen: {value}",
  "chat.jira.fact.updateRemove": "Aus {fieldId} entfernen: {value}",

  "chat.jira.resultUnavailable": "Ergebnis nicht verfügbar",
  "chat.requirements.details": "Anforderungen ansehen",
  "chat.documents.details": "Dokumentergebnis ansehen",
  "chat.review.details": "Bewertungsergebnis ansehen",
  "chat.mcp.details": "MCP-Ergebnis anzeigen",
  "chat.jira.details": "Jira-Ergebnis ansehen",
  "chat.tool.mcpInput": "Werkzeugeingabe",
  "chat.tool.mcpOutput": "Werkzeugausgabe",
  "chat.tool.readableResultUnavailable": "Für dieses Ergebnis ist keine lesbare Ansicht verfügbar.",
  "chat.tool.readableResultHelp":
    "Bitte um eine unterstützte Ergebnisansicht. Wiederhole eine Aktion nicht nur wegen der fehlenden Darstellung; prüfe zuerst ihren bisherigen Ausgang.",
  "chat.jira.partial": "Jira-Teilergebnis. Nicht alle verfügbaren Daten sind enthalten.",
  "chat.jira.outcome.results": "Jira-Ergebnisse",
  "chat.jira.outcome.projectId": "Projekt-ID: {id}",
  "chat.jira.outcome.keyAvailable": "Dieser Projektschlüssel ist verfügbar.",
  "chat.jira.outcome.keyUnavailable":
    "Dieser Projektschlüssel ist nicht verwendbar. Wähle einen anderen Schlüssel.",
  "chat.jira.outcome.permissionGranted": "Berechtigung erteilt",
  "chat.jira.outcome.permissionDenied": "Berechtigung nicht erteilt",
  "chat.jira.outcome.moreResults": "{count} weitere Ergebnisse anzeigen",
  "chat.jira.outcome.moreResultsOne": "1 weiteres Ergebnis anzeigen",
  "chat.jira.outcome.openBoard": "Board öffnen",
  "chat.jira.outcome.returned": "Zurückgegebene Ergebnisse: {count}.",
  "chat.jira.outcome.returnedTotal": "{count} von {total} Ergebnissen zurückgegeben.",
  "chat.jira.outcome.staged": "Vorgänge im gespeicherten Entwurf: {count}.",
  "chat.jira.outcome.unresolved": "Noch ungeklärte Entwurfsverweise: {count}.",
  "chat.jira.outcome.unreadable": "Gespeicherte Ergebnisse ohne lesbare Details: {count}.",
  "chat.jira.outcome.required": "Erforderlich",
  "chat.jira.outcome.optional": "Optional",
  "chat.jira.outcome.active": "Aktiv",
  "chat.jira.outcome.inactive": "Inaktiv",
  "chat.jira.outcome.state.pending": "Ausstehend",
  "chat.jira.outcome.state.created": "Erstellt",
  "chat.jira.outcome.state.existing": "Bereits vorhanden",
  "chat.jira.outcome.state.failed": "Fehlgeschlagen",
  "chat.jira.outcome.state.uncertain": "Unklar",
  "chat.jira.outcome.state.skipped": "Übersprungen",
  "chat.jira.outcome.state.excluded": "Ausgeschlossen",
  "chat.jira.outcome.rule.parent-type-mismatch":
    "Das übergeordnete Issue muss einen erlaubten Vorgangstyp haben ({subject}).",
  "chat.jira.outcome.failure.authUnverified":
    "Jira konnte gerade nicht geprüft werden, deshalb wurde diese Anfrage nicht weitergegeben. Die Verbindung bleibt unverändert. Versuche es gleich noch einmal.",
  "chat.jira.outcome.failure.auth":
    "Jira hat das Token abgelehnt. Es ist möglicherweise abgelaufen oder widerrufen worden. Ersetze es am Jira Pod, verifiziere die Verbindung und versuche es erneut.",
  "chat.jira.outcome.failure.permission":
    "Prüfe die Berechtigung des Jira-Kontos für das angeforderte Projekt und die Aktion.",
  "chat.jira.outcome.failure.notFound":
    "Prüfe, ob der angeforderte Jira-Vorgang oder das Projekt existiert und für dieses Konto sichtbar ist.",
  "chat.jira.outcome.failure.rateLimited":
    "Jira hat Anfragen begrenzt. Warte vor einer weiteren Anfrage.",
  "chat.jira.outcome.failure.requirementUntraced":
    "Der Entwurf nennt die Anforderung nicht, die er umsetzt. Verweise auf ihre Anforderungs-ID aus dem Knowledge Pod. In Jira wurde nichts angelegt.",
  "chat.jira.outcome.failure.requirementCriteria":
    "Ein Abnahmekriterium der genannten Anforderung fehlt in der Beschreibung. Übernimm es wörtlich. In Jira wurde nichts angelegt.",
  "chat.jira.outcome.failure.requirementReferences":
    "Eine genannte Anforderungs-ID ist im Knowledge Pod unbekannt oder mehrdeutig. Prüfe die ID. In Jira wurde nichts angelegt.",
  "chat.jira.outcome.failure.requirementUnavailable":
    "Die Anforderungen konnten aus keinem Knowledge Pod gelesen werden. Wähle den Knowledge Pod mit dem Lastenheft. In Jira wurde nichts angelegt.",
  "chat.jira.outcome.failure.sourceChanged":
    "Die Quellanforderungen haben sich geändert. Lies sie erneut und bereite den Entwurf neu vor. In Jira wurde nichts geändert.",
  "chat.jira.outcome.identityConflict":
    "Prüfe in Jira, ob es einen passenden Vorgang gibt, bevor du mit dieser Änderung fortfährst.",
  "chat.jira.outcome.identityConflictKeys":
    "Prüfe {issues} in Jira auf einen möglichen Treffer, bevor du mit dieser Änderung fortfährst.",
  "chat.jira.outcome.identityConflictMoreOne":
    "Prüfe {issues} und einen weiteren möglichen Treffer in Jira, bevor du mit dieser Änderung fortfährst.",
  "chat.jira.outcome.identityConflictMore":
    "Prüfe {issues} und {count} weitere mögliche Treffer in Jira, bevor du mit dieser Änderung fortfährst.",
  "chat.jira.outcome.failure.conflict":
    "Der Jira-Stand hat sich geändert. Lies den aktuellen Vorgang, bevor du eine weitere Änderung anforderst.",
  "chat.jira.outcome.failure.transition":
    "Dieser Statusübergang ist nicht verfügbar. Lies die aktuellen Übergänge des Vorgangs.",
  "chat.jira.outcome.failure.bounds":
    "Das angeforderte Ergebnis überschritt eine Grenze. Grenze die Anfrage ein oder fordere eine kleinere Seite an.",
  "chat.jira.outcome.failure.response":
    "Jira lieferte eine unlesbare Antwort. Prüfe die Jira-Verbindung und die angeforderte Aktion.",
  "chat.jira.outcome.failure.refused":
    "Jira hat die Änderung abgelehnt und nennt oben den Grund. Fehlt dir dafür ein Recht, hilft die Jira-Administration.",
  "chat.jira.outcome.failure.fields":
    "Prüfe die erforderlichen Jira-Felder und Vorlagenregeln, bevor du die Änderung erneut anforderst.",
  "chat.jira.outcome.failure.readParameters":
    "Jira hat die Werte dieser Abfrage abgelehnt. Prüfe den verwendeten Projektschlüssel, Vorgangstyp oder Filter; es wurde nichts geändert.",
  "chat.jira.outcome.failure.invalidInput":
    "Keiko hat die Werte dieser Anfrage abgelehnt; es wurde nichts geändert.",
  "chat.jira.outcome.failure.unavailable":
    "Das Jira-Ergebnis ist nicht verfügbar. Prüfe die Verbindung und den Stand in Jira vor einer weiteren Anfrage.",
  "chat.requirements.tool": "Anforderungen",
  "chat.requirements.partial": "Nicht alle Anforderungen wurden gelesen.",
  "chat.requirements.read": "Anforderungen gelesen: {done} von {total}",
  "chat.requirements.cut.documentsNotExtracted":
    "Dokumente, die nicht gelesen werden konnten: {count}",
  "chat.requirements.cut.documentsOmitted": "Ausgelassene Dokumente: {count}",
  "chat.requirements.cut.unitsOmitted": "Ausgelassene Anforderungen: {count}",
  "chat.batch.outlining": "Anforderungen werden gruppiert …",
  "chat.batch.drafted": "{drafted} von {planned} Vorgängen entworfen",
  "chat.batch.stopped": "Abgebrochen nach {drafted} von {planned} Vorgängen",
  "chat.batch.stoppedOutlining": "Beim Gruppieren der Anforderungen abgebrochen",
  "chat.batch.failedOutlining": "Das Gruppieren der Anforderungen wurde nicht abgeschlossen",
  "chat.batch.failed": "Nicht abgeschlossen: {drafted} von {planned} Vorgängen entworfen",
  "chat.batch.complete":
    "{drafted} von {planned} Vorgängen entworfen · {covered} von {requirements} Anforderungen abgedeckt",
  "chat.batch.paused":
    "Pausiert nach {drafted} von {planned} Vorgängen. Weiter, um den Rest zu entwerfen",
  "chat.batch.none": "Keine Vorgänge entworfen",
  "chat.batch.uncovered": "Nicht abgedeckte Anforderungen: {count}",
  "chat.batch.unfinished": "Nicht fertiggestellte Vorgänge: {count}",
  "chat.batch.failedRequirements": "Anforderungen, die nicht entworfen werden konnten: {count}",
  "chat.batch.failedIssues": "Vorgänge, die nicht entworfen werden konnten: {count}",
  "chat.processing.draftBatch": "Entwurf erstellen",
  "chat.documents.tool": "Dokumente",
  "chat.folder.tool": "Verbundener Ordner",
  "chat.folder.details": "Ergebnis aus dem Ordner ansehen",
  "chat.folder.more.list": "In diesem Ordner gibt es noch mehr Einträge, als hier stehen.",
  "chat.folder.more.listIncomplete":
    "Der Ordner konnte nicht ganz gelesen werden. Es können Einträge fehlen.",
  "chat.folder.more.search": "Es gibt mehr Treffer, als hier stehen.",
  "chat.folder.more.searchUnavailable": "Einige Treffer konnten nicht mehr gelesen werden.",
  "chat.folder.more.read": "Die Datei kann nach diesen Zeilen weitergehen.",
  "chat.folder.outcome.results": "Ergebnisse aus dem Ordner",
  "chat.folder.outcome.directory": "Ordner",
  "chat.folder.outcome.entries": "Einträge",
  "chat.folder.outcome.hits": "Treffer",
  "chat.folder.outcome.filesSearched": "Durchsuchte Dateien",
  "chat.folder.outcome.lines": "Zeilen",
  "chat.folder.outcome.subfolder": "Unterordner",
  "chat.folder.refusal.invalidRequest":
    "Keiko hat im Ordner auf eine Weise nachgesehen, die nicht geht. Dabei wurde nichts gelesen.",
  "chat.folder.refusal.scopeDenied":
    "Das liegt außerhalb des verbundenen Ordners oder darf nicht gelesen werden.",
  "chat.folder.refusal.outOfRange":
    "Die Datei ist kürzer als die Stelle, ab der Keiko lesen wollte.",
  "chat.folder.refusal.notText": "Diese Datei ist kein Text. Keiko kann sie nicht lesen.",
  "chat.folder.refusal.noTextLayer":
    "Dieses Dokument enthält nur Bilder oder gescannte Seiten, keinen lesbaren Text.",
  "chat.folder.refusal.encrypted":
    "Dieses Dokument ist geschützt (Passwort oder Zertifikat) oder in einem alten Office-Format gespeichert.",
  "chat.folder.refusal.damaged": "Dieses Dokument ist beschädigt und lässt sich nicht öffnen.",
  "chat.folder.refusal.tooLarge": "Dieses Dokument ist zu groß zum Lesen.",
  "chat.folder.refusal.unreadable": "Die Datei konnte gerade nicht gelesen werden.",
  "chat.folder.refusal.budgetExhausted":
    "Keiko hat für diese Antwort schon so oft im Ordner nachgesehen, wie erlaubt ist.",
  "chat.folder.refusal.failed": "Das Nachsehen im Ordner hat nicht geklappt.",
  "chat.folder.refusal.authorityDenied":
    "Der verbundene Ordner wurde geändert, oder die Antwort war schon beendet.",
  "chat.folder.refusal.resultBound":
    "Das war zu viel Text auf einmal. Keiko muss weniger Zeilen lesen.",
  "chat.review.tool": "Dokumentenbewertung",
  "chat.knowledge.partial": "Teilergebnis. Nicht alle Dokumentinformationen sind enthalten.",
  "chat.knowledge.failure.cursorStale":
    "Keiko kann das Lesen an der bisherigen Stelle nicht fortsetzen.",
  "chat.knowledge.failure.documentOrCursorStale":
    "Keiko kann das ausgewählte Dokument nicht weiter lesen oder prüfen.",
  "chat.knowledge.failure.documentStaleOrOutOfScope":
    "Das ausgewählte Dokument wurde geändert oder liegt außerhalb der aktuell verbundenen Knowledge Pods.",
  "chat.knowledge.failure.sourceChanged":
    "Die verbundenen Quellen wurden während dieser Anfrage geändert.",
  "chat.knowledge.failure.retrievalUnavailable":
    "Keiko konnte die verbundenen Knowledge Pods nicht vollständig durchsuchen.",
  "chat.knowledge.search.number": "Suche {number}",
  "chat.knowledge.search.nothingNew": "Keine neuen Textstellen gefunden",
  "chat.knowledge.search.spent": "Alle Suchen aufgebraucht",
  "chat.knowledge.search.queryRequired": "Gib einen Suchbegriff ein.",
  "chat.knowledge.search.reindex":
    "Indexiere die verbundenen Knowledge Pods neu, bevor du erneut suchst.",
  "chat.knowledge.search.stopped": "Suche beendet",
  "chat.knowledge.failure.retryRetrieval":
    "Bitte Keiko in einer neuen Nachricht, die Dokumente erneut zu durchsuchen.",
  "chat.knowledge.failure.restartSource":
    "Bitte Keiko, die Dokumente aus den aktuell verbundenen Knowledge Pods erneut zu lesen.",
  "chat.knowledge.outcome.results": "Wissensergebnisse",
  "chat.knowledge.outcome.detected": "Erkannte Anforderungen",
  "chat.knowledge.outcome.matched": "Passende Anforderungen",
  "chat.knowledge.outcome.scanned": "Gelesene Dokumente",
  "chat.knowledge.outcome.documents": "Dokumente im gewählten Bestand",
  "chat.knowledge.outcome.notExtracted": "Dokumente ohne extrahierten Text",
  "chat.knowledge.outcome.documentsOmitted": "Ausgelassene Dokumente",
  "chat.knowledge.outcome.unitsOmitted": "Ausgelassene Anforderungen",
  "chat.knowledge.outcome.documentReference": "Dokumentreferenz",
  "chat.knowledge.outcome.document": "Dokument",
  "chat.knowledge.outcome.page": "Quellseite",
  "chat.knowledge.outcome.characters": "Zeichenbereich",
  "chat.knowledge.outcome.section": "Abschnitt",
  "chat.knowledge.outcome.criteria": "Akzeptanzkriterien aus der Quelle",
  "chat.knowledge.outcome.sourceUnavailable":
    "Der Quelltext war für dieses Ergebnis nicht verfügbar.",
  "chat.knowledge.outcome.emptyText": "Der zurückgegebene Text ist leer.",
  "chat.knowledge.outcome.originalPositions":
    "Die Positionen beziehen sich auf den ursprünglichen Dokumenttext.",
  "chat.knowledge.outcome.redactedPositions":
    "Die Positionen beziehen sich auf den redigierten Dokumenttext.",
  "chat.knowledge.outcome.extraction": "Extraktionsstatus",
  "chat.knowledge.outcome.sources": "Zitierte Dokumentreferenzen und Zeichenbereiche",
  "chat.knowledge.outcome.quoteTruncated": "Mindestens ein Quellenzitat ist gekürzt.",
  "chat.knowledge.outcome.question": "Klärungsfrage",
  "chat.knowledge.outcome.proposal": "Modellvorschlag; die Quelle bleibt unverändert.",
  "chat.knowledge.outcome.obligation": "Vorgeschlagene Verpflichtung",
  "chat.knowledge.outcome.criterion": "Vorgeschlagenes Akzeptanzkriterium",
  "chat.knowledge.outcome.conflict": "Möglicher Widerspruch",
  "chat.knowledge.outcome.omission": "Mögliche Lücke",
  "chat.knowledge.outcome.clarification": "Klärung erforderlich",
  "chat.knowledge.outcome.reviewScope":
    "Dies sind Prüfungsvorschläge für den zurückgegebenen Quellausschnitt. Sie belegen keine vollständige Prüfung des Dokuments oder Knowledge Pods.",
  "chat.knowledge.outcome.requirements": "Anforderungsreferenzen",
  "chat.knowledge.outcome.query": "Vorgeschlagene Änderungsabfrage",
  "chat.knowledge.outcome.changed": "Geänderte Anforderung",
  "chat.knowledge.outcome.removed": "Entfernte Anforderung",
  "chat.knowledge.outcome.untraced": "Anforderung ohne Nachverfolgung",
  "chat.knowledge.outcome.unchanged": "Unveränderte Anforderung",
  "chat.knowledge.outcome.changedCount": "Geänderte Anforderungen",
  "chat.knowledge.outcome.removedCount": "Entfernte Anforderungen",
  "chat.knowledge.outcome.untracedCount": "Anforderungen ohne Nachverfolgung",
  "chat.knowledge.outcome.unchangedCount": "Unveränderte Anforderungen",
  "chat.knowledge.outcome.linkedIssues": "Referenzierte Vorgänge",
  "chat.knowledge.outcome.returnedChars": "Zurückgegebene Zeichen",
  "chat.knowledge.outcome.documentChars": "Zeichen im gewählten Dokument",
  "chat.review.invalidModelOutput":
    "Das Dokument wurde gelesen, aber die Modellantwort war ungültig. Die Prüfung wurde nicht abgeschlossen.",
  "chat.review.modelUnavailable":
    "Das Dokument ist verfügbar. Für die Prüfung ist derzeit kein Modell verfügbar.",
  "chat.review.budgetUnavailable":
    "Das Dokument ist verfügbar. Das Budget für die Prüfung konnte nicht geprüft werden.",
  "chat.knowledgeCoverage.title": "Ergebnis mit Einschränkungen",
  "chat.knowledgeCoverage.pendingReads": "Offene Lesevorgänge: {count}.",
  "chat.knowledgeCoverage.unavailableDocuments":
    "Nicht verfügbare oder ausgelassene Dokumente: {count}.",
  "chat.knowledgeCoverage.refusedScopes": "Nicht verfügbare ausgewählte Wissensquellen: {count}.",
  "chat.knowledgeCoverage.failedOperations": "Abfragen ohne verwertbares Ergebnis: {count}.",
  "chat.knowledgeCoverage.omittedRequirements": "Nicht eingelesene Anforderungen: {count}.",
  "chat.knowledgeCoverage.truncatedRequirements":
    "Anforderungen mit gekürzten Quellfeldern: {count}.",
  "chat.knowledgeCoverage.missingCriteria":
    "Anforderungen ohne erkannte Akzeptanzkriterien in der Quelle: {count}.",
  "chat.knowledgeCoverage.requestedReviews":
    "Vollständig geprüfte Dokumente: {completed} von {requested} angefragten.",
  "chat.processing.repeated": "{label} · {count} Aufrufe",
  "chat.processing.showEarlier": "{count} frühere Aufrufe anzeigen",
  "chat.processing.hideEarlier": "Weniger Schritte anzeigen",
  "chat.processing.title": "Fortschritt",
  "chat.processing.request": "Anfrage empfangen",
  "chat.processing.continuing": "Nächsten Schritt vorbereiten",
  "chat.processing.response": "Antwort",
  "chat.processing.done": "Erledigt",
  "chat.processing.doneWithIssues": "Abgeschlossen mit Hinweisen",
  "chat.processing.active": "In Bearbeitung",
  "chat.processing.upcoming": "Als Nächstes",
  "chat.processing.approval": "Wartet auf Genehmigung",
  "chat.processing.input": "Wartet auf deine Eingabe",
  "chat.processing.failed": "Fehlgeschlagen",
  "chat.processing.cancelled": "Abgebrochen",
  "chat.processing.partial": "Teilweise erledigt",
  "chat.processing.attention": "Ergebnis unbestätigt",
  "chat.processing.blocked": "Nicht ausgeführt",
  "chat.processing.current": "Aktueller Schritt: {steps}",
  "chat.processing.checkOutcome": "Das unbestätigte Ergebnis in den Details prüfen.",
  "chat.processing.summary": "Bearbeitungsstatus: {state}",
  "chat.processing.numberedStep": "{step}. {label}",
  "chat.processing.step": "Schritt {step}: {label}. {state}.",
  "chat.processing.documents": "Dokumentübersicht lesen",
  "chat.processing.source": "Quelle lesen",
  "chat.processing.search": "Quelle durchsuchen",
  "chat.processing.retrieve": "Dokumente durchsuchen",
  "chat.processing.folder": "Im Ordner nachsehen",
  "chat.processing.folderList": "Ordner ansehen",
  "chat.processing.folderSearch": "Ordner durchsuchen",
  "chat.processing.folderRead": "Datei lesen",
  "chat.processing.requirements": "Anforderungen lesen",
  "chat.processing.review": "Inhaltlich prüfen",
  "chat.processing.changes": "Anforderungen vergleichen",
  "chat.processing.changeQueries": "Anforderungsänderungen suchen",
  "chat.jira.write.notDispatched": "Nicht an Jira gesendet",
  "chat.jira.write.rejected": "Jira-Aktion abgelehnt",
  "chat.jira.write.unchanged": "Bereits aktuell",
  "chat.jira.write.unchangedHelp":
    "Die gewünschten Werte stimmen bereits mit Jira überein. Es wurde nichts geändert.",
  "chat.jira.write.partial": "Nicht alles in Jira angelegt",
  "chat.jira.write.partialHelp":
    "Die angelegten Vorgänge bleiben bestehen. Prüfe sie in Jira, bevor du den Rest erneut anforderst.",
  "chat.jira.write.succeeded": "Jira-Änderung bestätigt",
  "chat.jira.write.unconfirmed": "Jira hat die Änderung angenommen; Bestätigung unvollständig",
  "chat.jira.write.unknown": "Ausgang der Jira-Aktion unbekannt",
  "chat.jira.write.pending": "Bestätigtes Jira-Ergebnis steht aus",
  "chat.jira.write.unconfirmedHelp":
    "Prüfe den aktuellen Stand in Jira, bevor du eine weitere Änderung anforderst. Diese Aktion wird nicht automatisch wiederholt.",
  "chat.jira.write.unknownHelp":
    "Die Änderung wurde möglicherweise ausgeführt. Prüfe Jira, bevor du eine weitere Änderung anforderst. Diese Aktion wird nicht automatisch wiederholt.",
  "chat.jira.write.pendingHelp":
    "Es liegt kein abschließendes Ergebnis vor. Das bestätigt keine laufende Ausführung. Die Aktion wird nicht automatisch wiederholt.",

  "atlassianConnectors.live.empty": "Noch keine Jira Pods.",
  "chat.jira.podUnavailable": "Aktueller Pod nicht verfügbar",
  "chat.jira.verifyRequired": "Verifikation erforderlich",
  "chat.jira.addToWorkspace": "Zum Arbeitsbereich hinzufügen",
  "chat.jira.workspaceHint":
    "Ziehe diesen Jira Pod auf den Workspace oder füge ihn mit dieser Schaltfläche hinzu. Verbinde seinen Port mit einem Chat.",
  "chat.jira.liveReady": "Verifizierter Jira Pod",
  "chat.jira.liveUnavailable":
    "Jira Pod nicht verfügbar; öffne das Fenster Knowledge Pods, um ihn zu prüfen oder neu zu verbinden.",
  "chat.connectors.title": "Konnektoren",
  "chat.connectors.active": "Konnektoren: {count} ausgewählt",
  "chat.connectors.mcp": "MCP-Server",
  "chat.connectors.jira": "Jira Pods",
  "chat.connectors.github": "GitHub-Pods",
  "chat.connectors.githubModelUnavailable":
    "Mit ausgewähltem GitHub-Pod werden Fragen erst beantwortet, wenn dieses Modell die Werkzeugprüfung unter Einstellungen > Modelle bestanden hat, du ein Modell wählst, das sie bestanden hat, oder du den GitHub-Pod ausschaltest.",
  "chat.connectors.githubUnavailable": "GitHub-Pod nicht verfügbar",
  "chat.connectors.githubVerify": "Verbindung des GitHub-Pods aktualisieren",
  "chat.connectors.knowledge": "Knowledge Pods",
  "chat.connectors.noKnowledgePods": "Noch keine Knowledge Pods",
  "chat.connectors.knowledgeLoadFailed": "Knowledge Pods konnten nicht geladen werden.",
  "chat.connectors.knowledgePolicyDenied": "Seine Richtlinie erlaubt Modellen kein Lesen",
  "chat.connectors.knowledgeLimit":
    "Limit: {limit} Knowledge Pods pro Aufgabe. Schalte einen aus, um einen anderen zu wählen.",
  "chat.connectors.knowledgeUnavailable": "Knowledge Pod nicht verfügbar",
  "chat.connectors.knowledgeNotReady": "Noch nicht bereit",
  "chat.connectors.knowledgeHelp": "Die Aufgabe liest nur die hier eingeschalteten Pods.",
  "chat.connectors.jiraLoadFailed": "Jira Pods konnten nicht geladen werden.",
  "chat.connectors.reloadList": "Erneut laden",
  "chat.connectors.checking": "Wird geprüft …",
  "chat.connectors.clearUnavailable": "Nicht verfügbare Auswahl entfernen",
  "chat.grounding.githubOnly": "Nur GitHub-Pod",
  "chat.grounding.jiraAndGithub": "Nur Jira- und GitHub-Pod",
  "githubPods.create": "GitHub-Pod erstellen",
  "githubPods.edit": "GitHub-Pod bearbeiten",
  "githubPods.namePlaceholder": "z. B. Team-Repositorys",
  "githubPods.baseUrlPlaceholder": "https://github.com",
  "githubPods.tokenAgain": "Gib zum erneuten Prüfen das Zugriffstoken noch einmal ein.",
  "githubPods.tokenHint":
    "Erstelle in deinen GitHub-Einstellungen ein feingranulares persönliches Zugriffstoken (fine-grained). Es wird nie wieder angezeigt.",
  "githubPods.tokenGuide.summary": "Welches Token muss ich erstellen?",
  "githubPods.tokenGuide.type":
    "Empfohlen: ein feingranulares persönliches Zugriffstoken, das nur die Repositorys umfasst, die dieser Pod braucht. Ein klassisches Token mit dem Scope repo funktioniert auch, erreicht aber jedes Repository, das du sehen kannst.",
  "githubPods.tokenGuide.readHeading": "Zum Lesen (erforderlich):",
  "githubPods.tokenGuide.read.pullRequests": "Pull requests: Read-only",
  "githubPods.tokenGuide.read.contents":
    "Contents: Read-only (Dateien, Commits, Branches, Releases)",
  "githubPods.tokenGuide.read.issues": "Issues: Read-only",
  "githubPods.tokenGuide.read.checks":
    "Commit statuses und Actions: Read-only (Commit-Status, Workflow-Läufe und Gründe für fehlgeschlagene Prüfungen). Metadata: Read-only ergänzt GitHub selbst.",
  "githubPods.tokenGuide.checksNote":
    "Prüfergebnisse (Checks): GitHub verweigert sie einem feingranularen Token unter Umständen. Dann nimm ein klassisches Token mit dem Scope repo.",
  "githubPods.tokenGuide.writeHeading": "Nur wenn Keiko auf GitHub etwas ändern soll:",
  "githubPods.tokenGuide.write.pullRequests":
    "Pull requests: Read and write (Reviews und Kommentare veröffentlichen, Pull Requests anlegen und ändern, Reviewer anfragen, Threads auflösen)",
  "githubPods.tokenGuide.write.issues":
    "Issues: Read and write (Issues anlegen, ändern und Issues und Pull Requests kommentieren)",
  "githubPods.tokenGuide.write.contents":
    "Contents: Read and write (Branches anlegen und löschen, Pull Requests mergen, Releases anlegen und veröffentlichen, Release Notes erzeugen)",
  "githubPods.tokenGuide.write.actions":
    "Actions: Read and write (fehlgeschlagene Jobs erneut ausführen)",
  "githubPods.tokenGuide.access":
    "Wähle als Resource owner das Konto oder die Organisation, der die Repositorys gehören. Muss die Organisation Tokens freigeben, liest das Token bis zur Freigabe durch einen Administrator nur öffentliche Daten. Ein klassisches Token für eine Organisation mit Single Sign-on braucht nach dem Erstellen Configure SSO.",
  "githubPods.tokenGuide.create": "Token auf GitHub erstellen",
  "githubPods.newConnection": "Neue Verbindung hinzufügen",
  "githubPods.connect.title": "GitHub verbinden",
  "githubPods.verifyConnection": "Verbindung prüfen",
  "githubPods.verifying": "Wird geprüft…",
  "githubPods.connection": "GitHub-Verbindung",
  "githubPods.connectionsFailed": "GitHub-Verbindungen konnten nicht geladen werden.",
  "githubPods.repositoriesFailed": "GitHub-Repositorys konnten nicht geladen werden.",
  "githubPods.repositories": "Repositorys",
  "githubPods.noRepositories": "Über diese Verbindung sind keine Repositorys erreichbar.",
  "githubPods.repositoryLimit":
    "Dieser Pod hat die maximale Anzahl an Repositorys erreicht ({limit}). Hebe eine Auswahl auf, um ein anderes Repository hinzuzufügen.",
  "githubPods.loadMore": "Weitere Repositorys laden",
  "githubPods.repositoryByName": "Repository per Name hinzufügen",
  "githubPods.repositoryByNameHint": "Gib es als owner/name ein, zum Beispiel octo-org/service.",
  "githubPods.repositoryByNameAdd": "Hinzufügen",
  "githubPods.repositoryByNameChecking": "Repository wird geprüft …",
  "githubPods.repositoryByNameInvalid": "Gib das Repository als owner/name ein.",
  "githubPods.repositoryByNameFailed":
    "Das Repository konnte nicht geprüft werden. Versuche es erneut.",
  "githubPods.defaultRepository": "Standard-Repository",
  "githubPods.templateSource": "Quelle für Review-Vorlagen",
  "githubPods.defaultTemplate": "Geprüftes Repository, dann persönliche Vorlagen",
  "githubPods.templateDirectory": "Ordner für Review-Vorlagen",
  "githubPods.templateDirectoryHint": "Der Standardordner ist .github/review-templates.",
  "githubPods.templateDirectoryInvalid": "Gib einen Ordnerpfad relativ zum Repository-Stamm an.",
  "githubReview.summary": "Zusammenfassung des Pull Requests",
  "githubReview.templates": "Review-Vorlagen",
  "githubReview.openPullRequest": "Pull Request auf GitHub öffnen",
  "githubReview.noTemplate": "Das Review kann ohne Vorlage fortgesetzt werden.",
  "githubReview.templateErrors": "Vorlagen mit Fehlern",
  "githubReview.factsMissing": "GitHub konnte einige Fakten für dieses Review nicht liefern.",
  "githubReview.sourceRepository": "Repository des Pull Requests",
  "githubReview.templateDiagnosticsShortened":
    "Einige Fehler bei der Vorlagenprüfung wurden ausgelassen.",
  "githubReview.sourceOrganization": "Vorlagen-Repository der Organisation",
  "githubReview.sourcePersonal": "Persönliche Vorlagen",
  "githubReview.templateUnavailable": "Keiko konnte die Vorlagenquelle nicht lesen.",
  "githubReview.pageExpired":
    "Öffne eine neue Zusammenfassung oder Vorlagenliste, um die Daten erneut von GitHub zu lesen.",
  "githubReview.templateRetry":
    "Versuche erneut, die Vorlagen zu laden, oder entscheide dich für ein Review ohne Vorlage.",
  "githubReview.templateListShortened":
    "{shown} von {total} Vorlagen werden angezeigt. Wenn du den Namen kennst, frage direkt nach der Vorlage.",
  "githubReview.templateListIncomplete":
    "Einige Vorlagendetails wurden ausgelassen. Wenn du den Namen kennst, frage direkt nach der Vorlage.",
  "githubReview.confirmBeforePublishing":
    "Bestätige vor der Veröffentlichung das genaue Review in Keiko.",
  "githubReview.publicationDeclined":
    "Das Review wurde abgelehnt. Keiko hat nichts auf GitHub veröffentlicht.",
  "githubReview.confirmAgain": "Öffne den aktuellen Entwurf und fordere die Bestätigung erneut an.",
  "githubReview.permissionToPublish":
    "Diese GitHub-Verbindung hat keine Schreibrechte für Pull Requests. Prüfe die Rechte des GitHub-Pods und verifiziere die Verbindung.",
  "githubReview.providerRejected":
    "Prüfe, ob der Pull Request offen ist und dein GitHub-Konto ihn prüfen darf. Öffne danach den Entwurf erneut.",
  "githubReview.pendingReview":
    "Du hast auf GitHub bereits ein ausstehendes Review. Schließe es dort ab oder verwirf es, bevor du es erneut versuchst.",
  "githubReview.ownReview":
    "Du kannst deinen eigenen Pull Request kommentieren. GitHub erlaubt Freigaben und Änderungswünsche von anderen Personen.",
  "githubReview.closedPull":
    "Öffne den Pull Request auf GitHub erneut, bevor du ein Review veröffentlichst.",
  "githubReview.adjustInlineAnchor":
    "Ein Inline-Kommentar liegt außerhalb des aktuellen Diffs. Passe Datei oder Zeile an und bereite das Review erneut vor.",
  "githubReview.movedHead":
    "Der Pull Request hat sich geändert. Du kannst ihn so lassen oder die neue Revision lesen und einen neuen Entwurf vorbereiten.",
  "githubReview.movedHeadSince": "Seit der vorbereiteten Revision geändert: {commits} und {files}.",
  "githubReview.movedHeadCommits": "{count} Commits",
  "githubReview.movedHeadCommitOne": "1 Commit",
  "githubReview.movedHeadFiles": "{count} Dateien",
  "githubReview.movedHeadFileOne": "1 Datei",
  "githubReview.movedHeadFilesAtLeast": "mindestens {count} Dateien",
  "githubReview.movedHeadFilesAtLeastOne": "mindestens 1 Datei",
  "githubReview.movedHeadRewritten":
    "Der Verlauf des Branches wurde umgeschrieben: {count} Commits der geprüften Linie sind nicht mehr im Branch, deshalb gibt es keine Zählung der Änderungen.",
  "githubReview.movedHeadRewrittenOne":
    "Der Verlauf des Branches wurde umgeschrieben: 1 Commit der geprüften Linie ist nicht mehr im Branch, deshalb gibt es keine Zählung der Änderungen.",
  "githubReview.movedHeadTooLarge":
    "Die Änderung seit der vorbereiteten Revision ist zu groß, um sie zu zählen.",
  "githubReview.alreadyPublished":
    "Dieser Text steht bereits im Pull Request. Öffne GitHub, um ihn zu prüfen.",
  "githubReview.turnBlocked":
    "Prüfe, ob die vorige Aktion auf GitHub angekommen ist, bevor du Keiko erneut um die Veröffentlichung bittest.",
  "githubReview.turnCapacity":
    "Starte eine neue Chatnachricht, um das nächste Review vorzubereiten.",
  "githubReview.storageUnavailable":
    "Keiko konnte die Aktion nicht sicher speichern. Prüfe den lokalen Speicher, bevor du es erneut versuchst.",
  "githubReview.needsSummary":
    "Füge eine kurze Zusammenfassung der Änderung hinzu, bevor du das Review vorbereitest.",
  "githubReview.lineBreaks":
    "Einige Zeilenumbrüche waren nicht lesbar. Bitte Keiko, den Entwurf erneut vorzubereiten.",
  "githubReview.shorterDraft": "Kürze den Review-Text und bereite das Review erneut vor.",
  "githubReview.adjustDraft":
    "Öffne den aktuellen Entwurf und prüfe den Pull Request und die Review-Details.",
  "githubReview.replyTargetUnavailable":
    "Wähle einen eigenständigen Review-Kommentar zu diesem Pull Request aus.",
  "githubReview.inlineLimit":
    "Keiko kann bis zu {maximum} Inline-Kommentare pro Review prüfen und anzeigen. Teile den Entwurf in kleinere Reviews auf.",
  "githubReview.refusedNextStep":
    "Öffne den Entwurf oder Pull Request und prüfe, was sich geändert hat.",
  "githubReview.draft": "Vorbereitetes GitHub-Review",
  "githubReview.published": "GitHub-Review veröffentlicht",
  "githubReview.revisionChangedAfterApproval":
    "Der Pull Request hat sich seit der Freigabe geändert.",
  "githubReview.publishedRevisionUnverified":
    "Keiko konnte die aktuelle Revision des Pull Requests nicht verifizieren.",
  "githubReview.localReceiptUnavailable":
    "GitHub hat die Veröffentlichung bestätigt. Keiko konnte den lokalen Beleg nicht aktualisieren.",
  "githubReview.refused": "GitHub-Review-Aktion abgelehnt",
  "githubReview.verifiedPrevious": "Früheres GitHub-Review verifiziert",
  "githubReview.verifiedPreviousReply": "Frühere GitHub-Antwort verifiziert",
  "githubReview.replyPublished": "GitHub-Antwort veröffentlicht",
  "githubReview.confirm": "Review veröffentlichen?",
  "githubReview.confirmReply": "Antwort veröffentlichen?",
  "githubReview.approvalExpiredState": "Die Bestätigung ist abgelaufen.",
  "githubReview.approvalRevokedState": "Die Bestätigung wurde widerrufen.",
  "githubReview.approvalExpired":
    "Die Bestätigung ist vor einer Entscheidung abgelaufen. Keiko hat nichts auf GitHub veröffentlicht.",
  "githubReview.approvalRevoked":
    "Keiko hat nichts auf GitHub veröffentlicht. Triff deine Entscheidung erneut auf der Entwurfskarte.",
  "githubReview.publicationOutcomeUnknown":
    "Keiko konnte das Ergebnis nicht verifizieren. Dieser Entwurf bleibt gesperrt. Prüfe den Pull Request auf GitHub. Falls nichts angekommen ist, kannst du einen neuen Entwurf vorbereiten.",
  "githubReview.approvalOutcomeUnknown":
    "Keiko konnte das Ergebnis nicht verifizieren. Prüfe den Pull Request auf GitHub, bevor du es erneut versuchst.",
  "githubReview.comment": "Als Kommentar veröffentlichen",
  "githubReview.approve": "Pull Request freigeben",
  "githubReview.requestChanges": "Änderungen anfordern",
  "githubReview.reply": "Antwort auf einen Kommentar von {author}",
  "githubReview.head": "Geprüfter Stand",
  "githubReview.commentOnly": "Nur kommentieren (keine Freigabe)",
  "githubReview.exactText": "Exakter Text",
  "githubReview.details": "Review-Details",
  "githubReview.provenanceTemplate": "Review-Vorlage",
  "githubReview.provenanceRevision": "Version der Vorlage",
  "githubReview.provenanceValidation": "Vorlagenprüfung",
  "githubReview.provenanceDisclosure": "Hinweis",
  "githubReview.provenanceNone": "Keine",
  "githubReview.preparedByKeiko": "Mit Keiko erstellt",
  "githubReview.fileComments": "Kommentare zu Dateien: {count}",
  "githubReview.consequenceReview":
    "Nach der Bestätigung erscheint das Review auf GitHub unter deinem Konto.",
  "githubReview.consequenceReply":
    "Nach der Bestätigung erscheint die Antwort auf GitHub unter deinem Konto.",
  "githubReview.summaryRisks": "Geprüfte Risiken",
  "githubReview.summaryNoRisks": "Kein Risiko mit verlinktem Beleg genannt.",
  "githubReview.summaryOmittedRisks":
    "Keiko hat Risikoangaben ohne verifizierbare Links ausgelassen ({count}).",
  "githubReview.notPublished": "Nicht veröffentlicht",
  "githubReview.publishReview": "Review veröffentlichen",
  "githubReview.publishReply": "Antwort veröffentlichen",
  "githubReview.declinePublication": "Nicht veröffentlichen",
  "githubReview.approvalWaiting": "Keiko wartet auf deine Entscheidung.",
  "githubReview.approvalAccepted":
    "Deine Entscheidung ist angekommen. Keiko bereitet die Veröffentlichung vor.",
  "githubReview.approvalSending": "Deine Entscheidung ist angekommen. Keiko sendet an GitHub.",
  "githubReview.approvalNotPublished": "Du hast entschieden, das nicht zu veröffentlichen.",
  "githubReview.approvalUnavailable":
    "Keiko konnte die Bestätigung nicht öffnen. Öffne den Entwurf erneut.",
  "githubReview.approvalWorking": "Keiko prüft deine Entscheidung …",
  "githubReview.publishStartFailed":
    "Keiko konnte die Bestätigung nicht öffnen. Versuche es erneut von diesem Entwurf aus.",
  "githubReview.publicationVerified": "Veröffentlichung auf GitHub bestätigt.",
  "githubReview.matchFoundUnconfirmed":
    "Das Ergebnis war unklar. Derselbe Text steht auf GitHub. Öffne den Pull Request, um ihn zu prüfen.",
  "githubReview.templateProblem":
    "Keiko konnte diese Vorlage nicht verwenden. Du kannst mit einem Review ohne Vorlage fortfahren.",
  "githubReview.preview": "Formatierte Vorschau",
  "githubReview.text": "Review-Text",
  "githubReview.replyExcerpt": "Auszug aus dem ursprünglichen Kommentar",
  "githubReview.replyExcerptShortened": "Der ursprüngliche Kommentar wird hier gekürzt angezeigt.",
  "githubReview.hiddenCharacters":
    "Der Text enthält {count} unsichtbare Zeichen. Sie sind unten als ‹U+…› markiert.",
  "githubReview.hiddenCharactersOne":
    "Der Text enthält 1 unsichtbares Zeichen. Es ist unten als ‹U+…› markiert.",
  "githubReview.digest": "Prüfsumme des Inhalts",
  "githubReview.inline": "Kommentar zu Zeile {line} in {path} ({side})",
  "githubReview.inlineRange": "Kommentar zu den Zeilen {start} bis {line} in {path} ({side})",
  "githubReview.inlineRangeSides":
    "Kommentar zu den Zeilen {start} ({startSide}) bis {line} ({side}) in {path}",
  "githubReview.replacesEarlierDraft":
    "Dieser Entwurf ersetzt deinen früheren Entwurf für diesen Pull Request. Der frühere kann nicht mehr veröffentlicht werden.",
  "githubReview.inlineFileWithoutDiff":
    "GitHub zeigt für eine der kommentierten Dateien keine Änderungen an (sie ist binär oder zu groß, nur umbenannt oder im Modus geändert, oder leer), deshalb lässt sich kein Kommentar an eine Zeile setzen. Schreibe die Anmerkung stattdessen in den Review-Text und bereite das Review erneut vor.",
  "githubReview.left": "alte Fassung",
  "githubReview.right": "neue Fassung",
  "githubReview.findings": "Checkliste der Vorlage",
  "githubReview.omittedUntemplatedSections":
    "{count} Abschnitte wurden ausgelassen, weil keine passende Vorlage gewählt war.",
  "githubReview.omittedTemplatedDetails": "Freitextdetails wurden im Vorlagenentwurf ausgelassen",
  "githubReview.omittedUnknownSections":
    "{count} Abschnitte passen nicht zur Vorlage und wurden nicht übernommen.",
  "githubReview.omittedDuplicateSections": "{count} doppelte Abschnitte wurden nicht übernommen.",
  "githubReview.openPublished": "Auf GitHub öffnen",
  "githubPods.empty": "Noch keine GitHub-Pods.",
  "githubPods.loadFailed": "GitHub-Pods konnten nicht geladen werden.",
  "githubPods.retry": "Erneut versuchen",
  "githubPods.save": "GitHub-Pod speichern",
  "githubPods.saveFailed":
    "Der GitHub-Pod konnte nicht gespeichert werden. Öffne ihn erneut und versuche es noch einmal.",
  "githubPods.connectionSaveFailed":
    "Die Verbindung konnte nicht gespeichert werden. Prüfe Adresse und Token und versuche es noch einmal.",
  "githubPods.connectionSaveUnanswered":
    "Keiko hat keine Antwort bekommen. Ob die Verbindung gespeichert ist, steht nicht fest. Wenn ja, kannst du sie oben unter „GitHub-Verbindung“ auswählen. Sonst versuche es noch einmal.",
  "githubPods.saveUnanswered":
    "Keiko hat keine Antwort bekommen. Ob der GitHub-Pod gespeichert ist, steht nicht fest. Schließe das Formular und sieh in der Liste nach, bevor du es noch einmal versuchst.",
  "githubPods.drag": "GitHub-Pod {name} ziehen",
  "githubPods.workspaceHint":
    "Ziehe diesen GitHub-Pod auf die Arbeitsfläche oder füge ihn mit dieser Schaltfläche hinzu. Verbinde seinen Anschluss mit einem Chat.",
  "githubPods.state.connectionMissing": "Verbindung fehlt",
  "githubPods.state.updateRequired": "Aktualisierung nötig",
  "githubPods.state.tokenExpired": "Token abgelaufen",
  "githubPods.state.tokenRefused": "Zugriff erneuern",
  "githubPods.hint.connectionMissing":
    "Die Verbindung dieses Pods wurde entfernt. Bearbeite den Pod und wähle eine Verbindung.",
  "githubPods.hint.updateRequired":
    "Das Token dieser Verbindung wurde geändert. Aktualisiere die Verbindung, bevor du diesen Pod verwendest.",
  "githubPods.hint.tokenExpired":
    "Das Token ist abgelaufen. Ersetze es, bevor du diesen Pod verwendest.",
  "githubPods.hint.tokenRefused":
    "GitHub hat den Zugriff bei der letzten Prüfung abgelehnt. Erneuere ihn auf GitHub oder ersetze das Token, bevor du diesen Pod verwendest.",
  "githubPods.updateConnection": "Verbindung aktualisieren",
  "githubPods.tokenExpires": "Token läuft am {time} ab",
  "githubPods.account": "Angemeldet als {account} · {baseUrl}",
  "githubPods.permissions.unknown": "Repository-Berechtigungen sind noch nicht bestätigt.",
  "githubPods.permissions.classic":
    "Ermittelte Berechtigungsbereiche des klassischen Tokens: {scopes}",
  "githubPods.permissions.classicEmpty":
    "GitHub hat keine Berechtigungsbereiche für das klassische Token gemeldet.",
  "githubPods.rotateTitle": "GitHub-Token ersetzen",
  "githubPods.rotateHint":
    "Der Pod und seine Chat-Verbindungen bleiben erhalten. Keiko prüft das neue Token sofort.",
  "githubPods.verified": "GitHub-Verbindung bestätigt.",
  "githubPods.tokenNotReplaced":
    "Der Token wurde nicht ersetzt, weil kein Pod diese Verbindung mehr nutzt. Lade die Liste neu.",
  "githubPods.tokenPartlyReplaced":
    "Der neue Token gilt jetzt für {moved} von {total} Pods. Die übrigen nutzen weiter den bisherigen Token; prüfe sie einzeln.",
  "githubPods.tokenOtherAccount":
    "Dieser Token gehört zu einem anderen GitHub-Konto. Der Pod liest als {account}, und ein neuer Token muss von diesem Konto sein. Es wurde nichts geändert.",
  "githubPods.tokenReplacementPaused":
    "Die Token-Ersetzung ist angehalten: Der neue Token gilt für {moved} von {total} Pods. Wähle später „Ersetzung fortsetzen“; der Token muss nicht erneut eingegeben werden. Oder lass die übrigen Pods über das Pod-Menü beim bisherigen Token.",
  "githubPods.hint.replacementPaused":
    "Eine Token-Ersetzung ist angehalten: Der neue Token gilt für {moved} von {total} Pods.",
  "githubPods.resumeReplacement": "Ersetzung fortsetzen",
  "githubPods.endReplacement": "Rest beim bisherigen Token lassen",
  "githubPods.unusedConnectionKept":
    "Der neue Token ist aktiv. Eine nicht mehr genutzte Verbindung konnte nicht gelöscht werden; entferne sie im Pod-Formular über „Unbenutzte Verbindung entfernen“.",
  "githubPods.candidateTokenKept":
    "Der bisherige Token ist weiter in Gebrauch. Der neue Token wurde gespeichert, konnte aber nicht wieder gelöscht werden; entferne ihn im Pod-Formular über „Unbenutzte Verbindung entfernen“.",
  "githubPods.operationFailed": "Die Aktion ist fehlgeschlagen. Versuche es erneut.",
  "githubPods.removeConfirm":
    "Diesen GitHub-Pod entfernen? Verbundene Chats werden getrennt. Das Token wird mit entfernt, wenn kein anderer Pod es verwendet.",
  "githubPods.removeUnusedConnection": "Unbenutzte Verbindung entfernen",
  "githubPods.loading": "Wird geladen …",
  "githubResults.viewResult": "GitHub-Ergebnis anzeigen",
  "githubResults.catalogChecking": "Verfügbare GitHub-Aktionen werden geprüft",
  "githubResults.catalogChecked": "Keiko hat die verfügbaren GitHub-Aktionen geprüft",
  "githubChange.field.repository": "Repository",
  "githubChange.field.number": "Nummer des Issues oder Pull Requests",
  "githubChange.field.title": "Titel",
  "githubChange.field.body": "Text",
  "githubChange.field.state": "Status",
  "githubChange.field.removedLabels": "Zu entfernende Labels",
  "githubChange.field.removedAssignees": "Zu entfernende Zuständige",
  "githubChange.field.removedMilestoneTitle": "Titel des Meilensteins",
  "githubChange.removalSensitive":
    "Ein Label, ein Benutzername oder ein Meilensteintitel könnte einen Zugangsschlüssel enthalten. Prüfe die Änderung auf GitHub.",
  "githubChange.field.removedMilestone": "Zu entfernender Meilenstein",
  "githubChange.field.labels": "Labels",
  "githubChange.field.assignees": "Zuständige Personen",
  "githubChange.field.reviewers": "Reviewer",
  "githubChange.field.teamReviewers": "Reviewer-Teams",
  "githubChange.field.milestone": "Meilenstein",
  "githubChange.field.branch": "Branch",
  "githubChange.field.head": "Quellrevision oder Quellbranch",
  "githubChange.field.base": "Zielbranch",
  "githubChange.field.draft": "Entwurf",
  "githubChange.field.commit": "Commit",
  "githubChange.field.threadId": "ID des Review-Threads",
  "githubChange.field.strategy": "Merge-Strategie",
  "githubChange.field.baseRef": "Zielbranch",
  "githubChange.field.openPullCount":
    "Offene Pull Requests mit diesem Quell-Branch (Löschen kann sie schließen)",
  "githubChange.incompletePreflight":
    "GitHub hat mehr Seiten geliefert, als Keiko prüfen kann. Die Änderung erfordert eine vollständige Prüfung.",
  "githubChange.branchDefault": "Der Standard-Branch kann nicht gelöscht werden.",
  "githubChange.branchProtected": "Dieser Branch ist geschützt und kann nicht gelöscht werden.",
  "githubChange.branchOpenBase":
    "Ein offener Pull Request hat diesen Ziel-Branch. Ändere das Ziel oder schließe ihn vor dem Löschen.",
  "githubChange.branchChanged":
    "Der Branch oder seine offenen Pull Requests haben sich geändert. Prüfe die Auswirkungen vor dem Löschen.",
  "githubChange.field.baseSha": "Ziel-Commit",
  "githubChange.field.headSha": "Quell-Commit",
  "githubChange.blocker.checks-failing":
    "Die erforderlichen Prüfungen sind noch nicht erfolgreich.",
  "githubChange.blocker.approvals-missing": "Erforderliche Freigaben fehlen.",
  "githubChange.blocker.conflicts": "Die Branches haben Merge-Konflikte.",
  "githubChange.blocker.branch-protection": "Der Branch-Schutz verhindert das Zusammenführen.",
  "githubChange.blocker.merge-queue-position": "Das Repository verlangt seine Merge-Warteschlange.",
  "githubChange.blocker.provider-policy": "Eine Repository-Regel verhindert das Zusammenführen.",
  "githubChange.blocker.pr-not-open": "Der Pull Request ist geschlossen.",
  "githubChange.blocker.pr-already-merged": "Der Pull Request wurde bereits zusammengeführt.",
  "githubChange.blocker.draft-pr": "Der Pull Request ist noch ein Entwurf.",
  "githubChange.blocker.strategy-unavailable": "Die gewählte Merge-Strategie ist nicht verfügbar.",
  "githubChange.blocker.readiness-unknown":
    "GitHub konnte die Voraussetzungen für das Zusammenführen nicht prüfen.",
  "githubChange.blocker.provider-error": "GitHub konnte die Repository-Regeln nicht prüfen.",
  "githubChange.create-issue": "Issue erstellen",
  "githubChange.update-issue": "Issue oder Pull Request bearbeiten",
  "githubChange.comment-issue": "Kommentar hinzufügen",
  "githubChange.create-pull-request": "Pull Request erstellen",
  "githubChange.update-pull-request": "Pull Request bearbeiten",
  "githubChange.mark-ready": "Pull Request zum Review freigeben",
  "githubChange.request-reviewers": "Review anfordern",
  "githubChange.remove-reviewers": "Reviewer entfernen",
  "githubChange.create-branch": "Remote-Branch erstellen",
  "githubChange.delete-branch": "Remote-Branch löschen",
  "githubChange.resolve-thread": "Review-Diskussion erledigen",
  "githubChange.reopen-thread": "Review-Diskussion wieder öffnen",
  "githubChange.merge-pull-request": "Pull Request mergen",
  "githubChange.field.tag": "Tag",
  "githubChange.field.target": "Ziel-Branch oder Commit",
  "githubChange.field.prerelease": "Vorabversion",
  "githubChange.field.tagExists": "Tag existiert bereits",
  "githubChange.field.bodyTruncated": "Text hier gekürzt",
  "githubChange.value.yes": "Ja",
  "githubChange.value.no": "Nein",
  "githubChange.field.assets": "Angehängte Dateien",
  "githubChange.field.pullTemplate": "Pull-Request-Vorlage",
  "githubChange.field.runId": "Workflow-Lauf-ID",
  "githubChange.field.workflow": "Workflow",
  "githubChange.field.event": "Gestartet durch Ereignis",
  "githubChange.field.attempt": "Aktueller Versuch",
  "githubChange.value.pullTemplate.kept":
    "Die Beschreibung enthält jede Abschnittsüberschrift der Vorlage des Repositorys.",
  "githubChange.value.pullTemplate.missing":
    "Der Beschreibung fehlen Abschnittsüberschriften der Vorlage des Repositorys (fehlend: {count}). Du kannst den Pull Request trotzdem erstellen.",
  "githubChange.value.pullTemplate.none": "Das Repository hat keine Pull-Request-Vorlage.",
  "githubChange.value.pullTemplate.no-sections":
    "Die Pull-Request-Vorlage des Repositorys hat keine Abschnittsüberschriften zum Vergleichen, deshalb kann Keiko die Beschreibung nicht damit abgleichen.",
  "githubChange.value.pullTemplate.unavailable":
    "Keiko konnte die Pull-Request-Vorlage des Repositorys nicht lesen.",
  "githubChange.field.becomesLatest": "Wird das neueste Release",
  "githubChange.field.notesGenerated": "Von GitHub erzeugte Notizen, unverändert",
  "githubChange.value.noAssets": "Keine",
  "githubChange.value.assetsMore": "{names} und {count} weitere",
  "githubChange.field.releaseId": "Release-ID",
  "githubChange.create-release": "Release-Entwurf erstellen",
  "githubChange.publish-release": "Release veröffentlichen (öffentlich)",
  "githubChange.rerun-failed-jobs": "Fehlgeschlagene Jobs erneut ausführen",
  "githubChange.rerunPermission":
    "GitHub hat das erneute Ausführen abgelehnt. Das Token der Verbindung braucht die Berechtigung „Actions“ mit Lesen und Schreiben.",
  "githubChange.rerunChanged":
    "Keiko hat keine Jobs erneut ausgeführt, weil sich der Pull Request oder der Lauf nach der Vorschau geändert hat. Frage noch einmal, um den aktuellen Stand zu sehen.",
  "githubChange.sendingOff":
    "Neue Pull Requests aus Keiko sind hier ausgeschaltet. Deine Administration kann das ändern. Auf GitHub wurde nichts geändert.",
  "githubChange.rerunNotCurrent":
    "Keiko hat keine Jobs erneut ausgeführt. Dieser Lauf gehört zu einem älteren Commit des Pull Requests, und Keiko führt nur Läufe des aktuellen Commits des Pull Requests erneut aus. Frage stattdessen nach dem aktuellen Lauf.",
  "githubChange.rerunNotFailed":
    "Keiko hat keine Jobs erneut ausgeführt. Der Lauf muss mit Fehler, Zeitüberschreitung oder Abbruch beendet sein und zu diesem Pull Request gehören.",
  "githubChange.rerunUnknown":
    "GitHub hat das erneute Ausführen nicht bestätigt. Öffne den Lauf auf GitHub: Zeigt er einen neuen Versuch, wurde es gestartet. Falls nicht, starte es dort mit „Re-run failed jobs“, denn Keiko wiederholt diesen Versuch nicht von selbst.",
  "githubResults.releases": "GitHub-Releases",
  "githubResults.release": "GitHub-Release",
  "githubResults.releaseByTag": "GitHub-Release zum Tag",
  "githubResults.releaseAssets": "Dateien eines GitHub-Releases",
  "githubResults.releaseNotes": "Erzeugte Release-Notizen",
  "githubResults.releaseNotesPreview":
    "Das ist eine Vorschau. Auf GitHub wurde nichts angelegt. Übernimm den Text in einen Release-Entwurf, wenn du ihn möchtest.",
  "githubResults.digest": "Prüfsumme {value}",
  "githubResults.checkFailures": "Fehlgeschlagene Checks",
  "githubReview.audit": "Review-Auswertung",
  "githubChange.issue": "GitHub-Issue",
  "githubChange.search-issues": "GitHub-Issue-Suche",
  "githubChange.search-pulls": "GitHub-Pull-Request-Suche",
  "githubChange.search-code": "GitHub-Codesuche",
  "githubChange.branches": "GitHub-Branches",
  "githubChange.commits": "GitHub-Commitverlauf",
  "githubChange.confirm": "GitHub-Änderung bestätigen",
  "githubChange.noChange": "Diese Änderung wurde nicht an GitHub gesendet.",
  "githubChange.change": "Änderung auf GitHub",
  "githubChange.verified": "Änderung auf GitHub bestätigt.",
  "githubChange.verifiedNumber": "Änderung für #{number} auf GitHub bestätigt.",
  "githubChange.approvalInvalid":
    "Die Bestätigung ist nicht mehr gültig. Prüfe die Änderung erneut, bevor du sie sendest.",
  "githubChange.confirmationUnavailable":
    "Keiko konnte keine Bestätigung einholen. Die Änderung wurde nicht an GitHub gesendet.",
  "githubChange.invalidRequest":
    "Keiko hat die Änderung nicht gesendet. Prüfe Repository, Ziel und die angegebenen Werte.",
  "githubChange.nativeRejection":
    "GitHub hat die Änderung abgelehnt. Prüfe vor einem neuen Versuch die Repository-Regeln und den aktuellen Stand.",
  "githubChange.storageUnavailable":
    "Keiko konnte den lokalen Eintrag zu dieser Änderung nicht verifizieren. Prüfe GitHub vor einem neuen Versuch.",
  "githubChange.connectionChanged":
    "Die GitHub-Verbindung oder ihre Berechtigungen haben sich geändert. Prüfe den aktuellen Stand auf GitHub und verbinde den Pod erneut.",
  "githubChange.accessDenied":
    "GitHub hat den Zugriff auf die Änderung verweigert. Prüfe die Repository-Berechtigungen des verbundenen Kontos.",
  "githubChange.unsafeConnection":
    "Keiko hat den Vorgang angehalten, weil die Verbindung oder die Antwort nicht sicher geprüft werden konnte. Prüfe die Verbindung des GitHub-Pods.",
  "githubChange.apiUnavailable":
    "Keiko konnte die Antwort der GitHub-API nicht prüfen. Prüfe den aktuellen Stand auf GitHub.",
  "githubChange.turnBusy":
    "Dieser Chat-Schritt kann keine weitere Änderung starten. Prüfe die ausstehende Aktion im Chat.",
  "githubChange.repeatBlocked":
    "Eine frühere Aktion steht im Konflikt mit dieser Anfrage. Prüfe ihr Ergebnis auf GitHub, bevor du eine weitere Anfrage stellst.",
  "githubChange.interrupted":
    "Die Aktion wurde unterbrochen. Prüfe den aktuellen Stand auf GitHub, bevor du sie erneut startest.",
  "githubChange.cannotVerify":
    "Keiko konnte die Änderung nicht verifizieren. Prüfe vor einem neuen Versuch den aktuellen Stand auf GitHub.",
  "githubChange.targetChanged":
    "Der Pull Request hat sich nach der Vorschau geändert. Keiko hat den Merge nicht gesendet. Prüfe die aktuellen Revisionen und fordere ihn erneut an.",
  "githubChange.issueStatePresent":
    "GitHub zeigt bereits den gewünschten Zustand des Issues. Keiko hat keine weitere Änderung gesendet.",
  "githubChange.unknown":
    "Das Ergebnis ist ungewiss. Prüfe das Ziel auf GitHub vor einem erneuten Versuch.",
  "githubChange.runInProgress":
    "Dieser Workflow-Lauf ist noch nicht beendet und hat deshalb keine fehlgeschlagenen Jobs zum Wiederholen. Warte, bis er endet, und frage erneut.",
  "githubChange.mergeBlocked": "Die aktuellen Prüfungen oder Branch-Regeln verhindern den Merge.",
  "githubChange.declined": "Die Änderung wurde abgelehnt.",
  "githubChange.requireConfirmation":
    "Fordere diese Änderung ausdrücklich im Chat an, um sie vor dem Senden zu prüfen.",
  "githubChange.labels": "Labels: {value}",
  "githubChange.assignees": "Zuständige: {value}",
  "githubChange.milestone": "Meilenstein: {value}",
  "githubResults.read": "GitHub lesen",
  "githubResults.pullRequest": "GitHub-Pull-Request",
  "githubResults.pullRequests": "GitHub-Pull-Requests",
  "githubResults.reviewQueue": "GitHub-Pull-Requests, die auf dein Review warten",
  "githubResults.diff": "Kombinierter GitHub-Diff",
  "githubResults.commits": "Commits des Pull Requests",
  "githubResults.files": "Geänderte Dateien",
  "githubResults.content": "Datei im geprüften Commit",
  "githubResults.compare": "Commit-Vergleich",
  "githubResults.checks": "GitHub-Checks",
  "githubResults.statuses": "Commit-Status",
  "githubResults.reviews": "GitHub-Reviews",
  "githubResults.pendingReview": "Ausstehendes GitHub-Review",
  "githubResults.reviewComments": "Inline-Review-Kommentare",
  "githubResults.comments": "Pull-Request-Kommentare",
  "githubResults.reviewThreads": "GitHub-Review-Threads",
  "githubResults.fileCount": "Dateien: {count}",
  "githubResults.commentCount": "Kommentare: {count}",
  "githubResults.reviewCommentCount": "Review-Kommentare: {count}",
  "githubResults.commitCount": "Commits: {count}",
  "githubResults.additions": "Hinzugefügt: {count}",
  "githubResults.deletions": "Entfernt: {count}",
  "githubResults.byteCount": "{count} Byte",
  "githubResults.byteCountOne": "1 Byte",
  "githubResults.line": "Zeile {count}",
  "githubResults.open": "Offen",
  "githubResults.closed": "Geschlossen",
  "githubResults.merged": "Zusammengeführt",
  "githubResults.draft": "Entwurf",
  "githubResults.prerelease": "Vorabversion",
  "githubResults.published": "Veröffentlicht",
  "githubResults.releaseTag": "Tag {value}",
  "githubResults.checksFailed": "{count} Checks fehlgeschlagen",
  "githubResults.checkFailedOne": "1 Check fehlgeschlagen",
  "githubResults.noFailedChecks": "Keine fehlgeschlagenen Checks",
  "githubResults.checksIncomplete": "Unvollständig: Weitere Checks könnten fehlgeschlagen sein",
  "githubResults.checkDetailsIncomplete": "Details sind unvollständig",
  "githubResults.checkGapLeftOut":
    "Einige Fehlerzeilen oder Texte wurden wegen der Größenbegrenzung weggelassen, daher können weitere Prüfungen fehlgeschlagen sein.",
  "githubResults.checkGapStatus":
    "Commit-Status konnten nicht vollständig gelesen werden, daher können weitere Prüfungen fehlgeschlagen sein.",
  "githubResults.checkGapJobDetail":
    "Die Schritte des Workflow-Jobs konnten mit den Berechtigungen dieser Verbindung nicht gelesen werden.",
  "githubResults.checkGapLog":
    "Nicht von jedem fehlgeschlagenen Job konnte das Log ausgezogen werden, daher fehlen einige letzte Logzeilen.",
  "githubResults.notSupported": "Nicht unterstützt",
  "githubResults.notSupportedDeferred":
    "Keiko unterstützt diese GitHub-Funktion noch nicht. Sie ist für eine spätere Version vorgesehen.",
  "githubResults.notSupportedNotPlanned":
    "Keiko plant keine Unterstützung für diese GitHub-Funktion.",
  "githubResults.notSupportedUnavailable":
    "Diese GitHub-Funktion ist in dieser GitHub-Umgebung nicht verfügbar.",
  "githubResults.changeInside": "In den Änderungen dieses Pull Requests",
  "githubResults.changeOutside": "Nicht in den Änderungen dieses Pull Requests",
  "githubResults.changeUnknown":
    "Unbekannt, ob diese Datei zu den Änderungen des Pull Requests gehört",
  "githubResults.statusDetails": "Details unter {value}",
  "githubResults.commitShort": "Commit {value}",
  "githubResults.releaseId": "Release-ID {value}",
  "githubResults.auditFollows": "Folgt {template}",
  "githubResults.auditLacks": "Folgt {template}, aber es fehlen: {sections}",
  "githubResults.auditNone": "Folgt keiner Review-Vorlage",
  "githubResults.auditReordered":
    "Folgt {template}, aber die Abschnitte stehen in falscher Reihenfolge",
  "githubResults.auditLacksUnnamed": "Folgt {template}, aber es fehlen Abschnitte",
  "githubResults.auditUnjudged": "Konnte nicht beurteilt werden",
  "githubResults.auditNoReviews": "Keine Reviews",
  "githubResults.auditIncomplete": "Nicht jedes Review konnte beurteilt werden",
  "githubResults.auditReviews": "Ausgewertete Reviews: {count}",
  "githubResults.auditSummaryPulls":
    "{pulls} Pull Requests im Zeitraum: {merged} zusammengeführt, {notMerged} nicht zusammengeführt",
  "githubResults.auditSummaryPullsOne":
    "1 Pull Request im Zeitraum: {merged} zusammengeführt, {notMerged} nicht zusammengeführt",
  "githubResults.auditSummaryFilters": "Zeitraum: {filters}",
  "githubResults.auditFilterSince": "ab {value}",
  "githubResults.auditFilterUntil": "bis {value}",
  "githubResults.auditFilterMergedOnly": "nur zusammengeführte",
  "githubResults.auditFilterAuthor": "Autor {value}",
  "githubResults.auditFilterReviewer": "geprüft von {value}",
  "githubResults.auditDecisionApproved": "Mit Freigabe auf dem zusammengeführten Stand: {count}",
  "githubResults.auditDecisionChanges": "Mit Änderungsanforderung zusammengeführt: {count}",
  "githubResults.auditDecisionNone": "Keine Freigabe auf dem zusammengeführten Commit: {count}",
  "githubResults.auditDecisionUnverified":
    "Nicht prüfbar (Reviews nicht vollständig gelesen oder unklare Entscheidung): {count}",
  "githubResults.auditTemplates": "Review-Vorlage: {parts}",
  "githubResults.auditTemplatesFollows": "{count} halten sie ein",
  "githubResults.auditTemplatesFollowsOne": "1 hält sie ein",
  "githubResults.auditTemplatesLacks": "{count} lassen Abschnitte aus",
  "githubResults.auditTemplatesLacksOne": "1 lässt Abschnitte aus",
  "githubResults.auditTemplatesNone": "{count} folgen keiner",
  "githubResults.auditTemplatesNoneOne": "1 folgt keiner",
  "githubResults.auditReviewer":
    "{login}: {pulls} Pull Requests (freigegeben {approved}, Änderungen gefordert {changes}, verworfen {dismissed}, nur kommentiert {comments})",
  "githubResults.auditReviewerOne":
    "{login}: 1 Pull Request (freigegeben {approved}, Änderungen gefordert {changes}, verworfen {dismissed}, nur kommentiert {comments})",
  "githubResults.auditReviewersMore": "{count} weitere Reviewer werden nicht aufgelistet",
  "githubResults.auditReviewersMoreOne": "1 weiterer Reviewer wird nicht aufgelistet",
  "githubResults.auditPartial":
    "Noch nicht vollständig: bisher {scanned} Pull Requests gelesen. Diese Zahlen betreffen nur sie.",
  "githubResults.auditPlacedByMerged":
    "Ein Pull Request liegt im Zeitraum, wenn sein Merge-Datum darin liegt. Ein Datum ohne Uhrzeit gilt als UTC-Tag. Reviews jedes Datums sind eingerechnet.",
  "githubResults.auditPlacedByUpdated":
    "Ein Pull Request liegt im Zeitraum, wenn seine letzte Änderung darin liegt. Ein Datum ohne Uhrzeit gilt als UTC-Tag. Reviews jedes Datums sind eingerechnet.",
  "githubResults.auditReviewsIncomplete":
    "Pull Requests, deren Reviews nur teilweise gelesen wurden: {count}. Die Zahlen dazu können zu niedrig sein.",
  "githubResults.auditReviewsIncompleteOne":
    "Bei 1 Pull Request wurden die Reviews nur teilweise gelesen. Seine Zahlen können zu niedrig sein.",
  "githubResults.auditReviewerUnknown":
    "{count} Pull Requests konnten für diesen Reviewer nicht geprüft werden und sind nicht mitgezählt.",
  "githubResults.auditReviewerUnknownOne":
    "1 Pull Request konnte für diesen Reviewer nicht geprüft werden und ist nicht mitgezählt.",
  "githubResults.auditOutsideDecisions":
    "Zusammengeführte Pull Requests mit einer Entscheidung eines Kontos, das GitHub nicht als Owner, Mitglied oder Collaborator zeigt: {count}. Diese Entscheidungen wurden bei den Merge-Entscheidungen nicht mitgezählt. GitHub verbirgt eine private Organisationsmitgliedschaft vor Konten, die sie nicht sehen dürfen.",
  "githubResults.auditOutsideDecisionsOne":
    "1 zusammengeführter Pull Request hat eine Entscheidung eines Kontos, das GitHub nicht als Owner, Mitglied oder Collaborator zeigt. Diese Entscheidung wurde bei den Merge-Entscheidungen nicht mitgezählt. GitHub verbirgt eine private Organisationsmitgliedschaft vor Konten, die sie nicht sehen dürfen.",
  "githubResults.auditPartialOne":
    "Noch nicht vollständig: bisher 1 Pull Request gelesen. Diese Zahlen betreffen nur ihn.",
  "githubResults.auditRowApproved": "Mit Freigabe zusammengeführt",
  "githubResults.auditRowChanges": "Mit Änderungsanforderung zusammengeführt",
  "githubResults.auditRowNone": "Keine Freigabe auf dem zusammengeführten Commit",
  "githubResults.auditRowUnverified": "Zusammengeführt, Freigabe nicht prüfbar",
  "githubResults.auditRowNotMerged": "Nicht zusammengeführt",
  "githubResults.passed": "Bestanden",
  "githubResults.failed": "Fehlgeschlagen",
  "githubResults.cancelled": "Abgebrochen",
  "githubResults.timedOut": "Zeitlimit erreicht",
  "githubResults.pending": "Ausstehend",
  "githubResults.inProgress": "In Bearbeitung",
  "githubResults.completed": "Abgeschlossen",
  "githubResults.skipped": "Übersprungen",
  "githubResults.neutral": "Neutral",
  "githubResults.approved": "Freigegeben",
  "githubResults.changesRequested": "Änderungen angefordert",
  "githubResults.commented": "Kommentiert",
  "githubResults.dismissed": "Verworfen",
  "githubResults.resolved": "Erledigt",
  "githubResults.unresolved": "Unerledigt",
  "githubResults.newTab": "(öffnet in einem neuen Tab)",
  "githubResults.showDiff": "Diff anzeigen",
  "githubResults.showFullText": "Vollständigen Text anzeigen",
  "githubResults.logExcerpt": "Log-Auszug",
  "githubResults.showWholeLogExcerpt": "Ganzen Auszug anzeigen",
  "githubResults.patchOmitted": "GitHub hat für diese Datei keinen Patch geliefert.",
  "githubResults.fileOmitted": "GitHub hat für diese Datei keinen lesbaren Text geliefert.",
  "githubResults.otherGitHub":
    "Dieser Pull-Request-Link gehört zu einem anderen GitHub als dem, an das dieser Pod gebunden ist ({host}). Keiko hat ihn nicht gelesen. Öffne ihn in einem Pod, der an dieses GitHub gebunden ist.",
  "githubResults.otherGitHubNamed":
    "Dieser Pull-Request-Link liegt auf {linkHost}, einem anderen GitHub als dem, an das dieser Pod gebunden ist ({host}). Keiko hat nichts gelesen oder geändert. Öffne ihn in einem Pod, der an {linkHost} gebunden ist.",
  "githubResults.outsideScope": "Dieses Repository liegt außerhalb des Bereichs des GitHub-Pods.",
  "githubResults.scopeMissing": "Verbinde einen aktiven GitHub-Pod und versuche es erneut.",
  "githubResults.patchTrimmed":
    "Dieser Diff ist gekürzt. Schreibe den Dateinamen in den Chat, um mehr davon zu sehen.",
  "githubResults.patchLeftOut":
    "Der Diff dieser Datei passt nicht auf diese Seite. Schreibe den Dateinamen in den Chat, um ihn zu sehen.",
  "githubResults.listChanged":
    "Der Pull Request hat sich geändert, seit diese Liste gelesen wurde. Frage im Chat erneut nach den geänderten Dateien, um die aktuelle Liste zu sehen.",
  "githubResults.textLeftOut": "Der Text dieses Eintrags passt nicht auf diese Seite.",
  "githubResults.diffDialogTitle": "Kombinierter Diff",
  "githubResults.diffDialogClose": "Diff-Fenster schließen",
  "githubResults.diffPartial":
    "Es wird nur ein Teil dieses Diffs angezeigt. Der Rest wurde wegen der Größenbegrenzung ausgelassen.",
  "githubResults.diffWindowPartial":
    "Dieses Fenster zeigt nur einen Teil des Diffs. Kopieren übernimmt den ganzen Text.",
  "githubResults.diffLayout": "Ansicht",
  "githubResults.diffLayoutUnified": "Untereinander",
  "githubResults.diffLayoutSplit": "Nebeneinander",
  "githubResults.diffFiles": "Dateien in diesem Diff",
  "githubResults.diffJumpToFile": "Zur Datei",
  "githubResults.diffChanges": "Änderungen",
  "githubResults.diffRawText": "Diff-Text",
  "githubResults.diffFileMode": "Der Dateimodus von {path} wurde von {from} auf {to} geändert.",
  "githubResults.diffRefused":
    "GitHub hat den kombinierten Diff abgelehnt. Frage nach der Dateiliste und dem Patch einer einzelnen Datei.",
  "githubResults.tokenExpired":
    "GitHub hat den Token abgelehnt. Prüfe die Verbindung des GitHub-Pods in den Knowledge Pods.",
  "githubResults.permissionMissing":
    "Dem GitHub-Token fehlt die Berechtigung für diesen Lesezugriff.",
  "githubResults.rateLimit":
    "GitHub hat Anfragen begrenzt. Versuche es nach dem Zurücksetzen des Limits erneut.",
  "githubResults.repositoryUnavailable":
    "Der GitHub-Token hat keinen Zugriff auf dieses Repository.",
  "githubResults.targetNotFound":
    "GitHub hat das nicht gefunden. Es existiert nicht, oder dieses Token darf es nicht sehen.",
  "githubResults.ssoRequired":
    "Die Organisation verlangt Single Sign-on. Ein klassisches Token autorisierst du dafür so: Öffne in GitHub Settings, Developer settings, Personal access tokens, wähle dieses Token, wähle Configure SSO und autorisiere die Organisation. Ein feingranulares Token wird beim Erstellen autorisiert: Erstelle ein neues mit der Organisation als Resource owner.",
  "githubResults.githubUnavailable":
    "GitHub meldet ein Problem auf der eigenen Seite. An deinem Token liegt es nicht. Versuche es in einigen Minuten erneut.",
  "githubResults.ipAllowList":
    "Die Organisation erlaubt nur freigegebene IP-Adressen, und die Adresse dieses Rechners steht nicht auf der Liste. Bitte den GitHub-Administrator der Organisation, sie freizugeben.",
  "githubResults.rateLimitReset": "Das Limit wird am {time} zurückgesetzt.",
  "githubResults.rateLimitRetry": "Versuche es in {seconds} Sekunden erneut.",
  "githubResults.rateLimitRetryOne": "Versuche es in 1 Sekunde erneut.",
  "githubResults.unreachable":
    "Keiko konnte GitHub nicht erreichen. Prüfe deine Verbindung und versuche erneut, die Daten zu lesen.",
  "githubResults.refused": "Dieser GitHub-Lesezugriff konnte nicht abgeschlossen werden.",
  "githubResults.morePages": "Nur diese Seite wird angezeigt. Weitere Ergebnisse sind verfügbar.",
  "githubResults.morePagesAsk":
    "Nur diese Seite wird angezeigt. Weitere Ergebnisse sind verfügbar; sag Keiko, dass es fortfahren soll.",
  "githubResults.showMore": "Weitere GitHub-Ergebnisse anzeigen",
  "githubResults.followUpPrompt":
    "Lies die nächsten GitHub-Ergebnisse mit {operation} und diesen Argumenten: {parameters}.",
  "githubResults.followUpFailed":
    "Die Folgefrage konnte nicht gesendet werden. Du kannst fragen: {text}",
  "githubResults.trimmed":
    "Einige Ergebnisse oder Textteile wurden wegen der Größenbegrenzung ausgelassen.",
  "githubResults.nativeRefused": "GitHub hat einige Dateiinhalte oder Patches ausgelassen.",
  "githubResults.hidden": "Verborgene Inhalte entfernt: {count}",
  "githubResults.empty": "Keine Ergebnisse.",
  "githubResults.searchCoverage": "{searched} von {total} Repositorys durchsucht.",
  "githubResults.searchCoverageOne": "{searched} von 1 Repository durchsucht.",
  "githubResults.searchWait": "Warte {seconds} Sekunden, bevor du diese Suche fortsetzt.",
  "githubResults.searchWaitOne": "Warte 1 Sekunde, bevor du diese Suche fortsetzt.",
  "githubResults.searchWindow":
    "Das lokale Suchfenster ist ausgeschöpft. Warte, bevor du die Suche fortsetzt.",
  "githubResults.searchIncomplete":
    "GitHub konnte die Suche nicht abschließen. Diese Liste kann unvollständig sein. Frage erneut oder grenze die Anfrage ein.",
  "githubResults.compareFileCap":
    "GitHub liefert bei einem Vergleich höchstens 300 geänderte Dateien. Weitere Dateien fehlen hier.",
  "githubResults.items": "GitHub-Ergebnisse",
  "githubResults.addRepository": "{repository} zum GitHub-Pod hinzufügen",
  "githubResults.scopeAdded": "Repository hinzugefügt. Frage erneut, um den Pull Request zu lesen.",
  "githubResults.scopeAddChanged":
    "Der GitHub-Pod wurde geändert. Wähle erneut Hinzufügen, um seine aktuellen Einstellungen zu verwenden.",
  "githubResults.scopeAddMissing": "Dieser GitHub-Pod wurde gelöscht.",
  "githubResults.scopeAddDisconnected":
    "Bestätige die Verbindung dieses GitHub-Pods in den Knowledge Pods, bevor du das Repository erneut anforderst.",
  "githubResults.scopeAddUnconfirmed":
    "Keiko konnte nicht bestätigen, ob das Repository hinzugefügt wurde. Wähle erneut Hinzufügen, um es zu prüfen.",
  "githubResults.scopeAddFailed":
    "Das Repository konnte nicht hinzugefügt werden. Prüfe den GitHub-Pod und seine Verbindung und wiederhole die Anfrage.",
  "chat.connectors.jiraAdministration": "Jira-Instanz administrieren",
  "chat.connectors.jiraAdministrationHelp":
    "Änderungen an gemeinsamer Jira-Konfiguration, etwa Masken und Monitoring, für diesen ausgewählten Pod gesondert erlauben. Gewöhnliche Jira-Schreibaktionen folgen weiterhin dem gewählten Modus. Vollzugriff aktiviert die Instanzverwaltung nicht; Jiras eigene Berechtigungen gelten weiterhin.",
  "chat.connectors.manage": "Verwalten",
  "chat.connectors.mcpUnavailable":
    "Diese Laufzeit kann keine eingerichteten MCP-Server verwenden.",
  "chat.connectors.mcpMappedChecking":
    "Keiko prüft, welche MCP-Server diese Laufzeit verwenden kann…",
  "chat.connectors.mcpMappedNamedTools": "Füge in den MCP-Einstellungen benannte Tools hinzu.",
  "chat.connectors.mcpMappedNameTooLong":
    "Wähle in den MCP-Einstellungen kürzere Tool-Namen oder benenne den Server um.",
  "chat.connectors.mcpMappedNameUnsupported":
    "Benenne den Server in den MCP-Einstellungen um, damit sein Name nicht mit keiko_ beginnt.",
  "chat.connectors.mcpMappedServerMissing":
    "Prüfe in den MCP-Einstellungen, ob der Server aktiviert ist.",
  "chat.connectors.noServers": "Keine MCP-Server eingerichtet",
  "chat.connectors.mcpLoadFailed": "MCP-Server konnten nicht geladen werden.",
  "chat.connectors.jiraAdministrationWaiting":
    "Der Jira Pod ist gerade nicht bereit. Die Freigabe bleibt gespeichert und gilt wieder, sobald der Pod bereit ist; du kannst sie hier ausschalten.",
  "chat.connectors.pods": "Pods",
  "chat.connectors.podsUnsupported": "Diese Coding-Runtime bietet keine Pods an.",
  "chat.connectors.noPods": "Noch keine Jira Pods",
  "chat.connectors.attention": "Prüfen",
  "chat.connectors.access": "Zugriff",
  "chat.connectors.failed": "Nicht gespeichert. Bitte erneut versuchen.",
  "atlassianConnectors.live.title": "Jira Live-Pods",
  "atlassianConnectors.connect.title": "Jira verbinden",
  "atlassianConnectors.live.connect": "Verbinden",
  "atlassianConnectors.live.add": "Jira Pod erstellen",
  "chat.mcp.tool": "MCP-Aktion",
  "chat.mcp.writeApproval.title": "MCP-Aktion freigeben",
  "chat.mcp.serverQuestion.title": "Der MCP-Server fragt vor dem Schreiben",
  "chat.mcp.serverQuestion.label": "Frage des Servers",
  "chat.mcp.write.serverDeclined":
    "Nicht bestätigt: Der Server wurde angewiesen, nicht zu schreiben",
  "chat.mcp.write.notDispatched": "Nicht an den MCP-Server gesendet",
  "chat.mcp.write.rejected": "MCP-Aktion abgelehnt",
  "chat.mcp.write.succeeded": "Aktion bestätigt",
  "chat.mcp.write.unconfirmed": "Der Server hat die Änderung angenommen; Bestätigung unvollständig",
  "chat.mcp.write.unknown": "Ergebnis der MCP-Aktion unbekannt",
  "chat.mcp.write.pending": "Warten auf ein bestätigtes MCP-Ergebnis",
  "chat.mcp.write.unconfirmedHelp":
    "Der Server hat Erfolg gemeldet, aber das endgültige Ergebnis konnte nicht bestätigt werden. Prüfe den entfernten Zustand vor einem weiteren Schreibzugriff.",
  "chat.mcp.write.unknownHelp":
    "Die Änderung wurde möglicherweise ausgeführt. Sie wird nicht automatisch wiederholt. Prüfe den entfernten Zustand vor einem weiteren Schreibzugriff.",
  "chat.mcp.write.pendingHelp":
    "Die Aktion hat begonnen. Warte auf ihr Ergebnis, bevor du einen weiteren Schreibzugriff startest.",
  "chat.jira.outcome.issues": "Jira-Vorgänge",
  "chat.jira.outcome.problems": "Was Jira gemeldet hat",
  "chat.jira.outcome.itemOrdinal": "Eintrag {position}",
  "chat.jira.outcome.notCreated": "Nicht angelegt: {count}",
  "chat.jira.outcome.draftProblem.draft-shape":
    "Der Entwurf hat kein lesbares Format. Bitte Keiko, die Vorgänge neu zu entwerfen.",
  "chat.jira.outcome.draftProblem.items-missing":
    "Der Entwurf enthält keine Vorgänge. Bitte Keiko, die anzulegenden Vorgänge zu nennen.",
  "chat.jira.outcome.draftProblem.item-shape":
    "enthält Angaben, die Keiko nicht lesen kann. Bitte Keiko, diesen Vorgang neu zu formulieren.",
  "chat.jira.outcome.draftProblem.item-ref":
    "hat keinen verwendbaren Namen. Bitte Keiko, jedem Vorgang einen eigenen kurzen Namen zu geben.",
  "chat.jira.outcome.draftProblem.item-ids":
    "hat kein gültiges Projekt oder keinen gültigen Vorgangstyp. Wähle Projekt und Vorgangstyp erneut aus.",
  "chat.jira.outcome.draftProblem.item-fields":
    "braucht eine Zusammenfassung und darf kein anderes Projekt oder keinen anderen Vorgangstyp nennen. Bitte Keiko, die Felder zu vervollständigen.",
  "chat.jira.outcome.draftProblem.item-parent":
    "hat einen übergeordneten Vorgang, den Keiko nicht lesen kann. Bitte Keiko, den übergeordneten Vorgang erneut zu nennen.",
  "chat.jira.outcome.draftProblem.item-links":
    "hat eine Verknüpfung, die Keiko nicht lesen kann. Bitte Keiko, Verknüpfungstyp, Richtung und Ziel erneut zu nennen.",
  "chat.jira.outcome.draftProblem.item-requirements":
    "hat Anforderungsverweise, die Keiko nicht lesen kann. Bitte Keiko, sie erneut aufzulisten.",
  "chat.jira.outcome.draftProblem.ref-duplicate":
    "Zwei Vorgänge haben denselben Namen. Bitte Keiko, jedem Vorgang einen eigenen Namen zu geben.",
  "chat.jira.outcome.draftProblem.ref-self":
    "nennt sich selbst als übergeordneten Vorgang oder Verknüpfungsziel. Bitte Keiko, auf einen anderen Vorgang zu verweisen.",
  "chat.jira.outcome.draftProblem.ref-unknown":
    "verweist auf einen Vorgang, der nicht im Entwurf steht. Füge ihn dem Entwurf hinzu oder nenne einen vorhandenen Vorgangsschlüssel.",
  "chat.jira.outcome.draftProblem.ref-cycle":
    "Die Beziehungen zwischen übergeordneten Vorgängen und Verknüpfungen bilden einen Kreis. Bitte Keiko, jeden übergeordneten Vorgang so zu wählen, dass er nicht von seinem Unterpunkt abhängt.",
  "chat.jira.outcome.draftItem": "Eintrag {position}",
  "chat.jira.outcome.draftItemUnknown": "Ein Eintrag",
  "chat.jira.outcome.draftRefusal.draft-not-found":
    "Der Entwurf ist nicht mehr verfügbar, deshalb wurde nichts geändert. Bitte Keiko, die Vorgänge neu zu entwerfen.",
  "chat.jira.outcome.draftRefusal.draft-changed":
    "Der Entwurf hat sich geändert, seit du ihn geprüft hast. Deshalb wurde nichts geändert. Prüfe den aktuellen Entwurf und gib ihn erneut frei.",
  "chat.jira.outcome.draftRefusal.connection-changed":
    "Die Jira-Verbindung hat sich geändert, seit dieser Entwurf erstellt wurde. Deshalb wurde nichts geändert. Erstelle den Entwurf erneut für das aktuelle Jira.",
  "chat.jira.outcome.itemUnlisted": "Eintrag, der nicht in deiner Anfrage stand",
  "chat.jira.outcome.more": "und {count} weitere",
  "chat.jira.outcome.newTab": "(öffnet Jira in einem neuen Tab)",
  "chat.jira.outcome.validation.required-field": "Ein Pflichtfeld in Jira fehlte.",
  "chat.jira.outcome.validation.unsupported-field":
    "Ein Pflichtfeld in Jira kann Keiko nicht befüllen.",
  "chat.jira.outcome.validation.invalid-field":
    "Ein Jira-Feld hatte einen Wert, den Jira nicht annimmt.",
  "chat.jira.outcome.validation.invalid-epic-link":
    "Der Epic Link zeigt auf einen Vorgang, der kein Epic ist oder den dieses Konto nicht sehen kann.",
  "chat.jira.outcome.validation.invalid-operation":
    "Die gewünschte Feldänderung ist in Jira nicht möglich.",
  "chat.jira.outcome.validation.bounds-exceeded": "Die Änderung war zu groß für einen Schritt.",
  "chat.jira.outcome.linksMissing":
    "Dieser Vorgang wurde schon angelegt, aber nicht alle gewünschten Verknüpfungen sind daran. Es wurde nichts noch einmal gesendet. Ergänze die fehlenden Verknüpfungen in Jira oder bitte Keiko darum.",
  "chat.jira.outcome.validation.named.required-field":
    "Das Jira-Feld „{field}“ ist ein Pflichtfeld, aber es wurde kein Wert dafür angegeben.",
  "chat.jira.outcome.validation.named.unsupported-field":
    "Das Jira-Feld „{field}“ lässt sich von Keiko aus nicht ausfüllen.",
  "chat.jira.outcome.validation.named.invalid-field":
    "Der Wert für das Jira-Feld „{field}“ ist keiner, den Jira akzeptiert.",
  "chat.jira.outcome.validation.named.invalid-operation":
    "Diese Änderung ist für das Jira-Feld „{field}“ nicht möglich.",
  "chat.jira.outcome.nothingSent": "Es wurde nichts an Jira gesendet.",
  "chat.jira.outcome.rules": "Nicht erfüllte Vorlagenregeln",
  "chat.jira.outcome.rule.summary-too-short": "Die Zusammenfassung ist zu kurz.",
  "chat.jira.outcome.rule.summary-too-long": "Die Zusammenfassung ist zu lang.",
  "chat.jira.outcome.rule.summary-pattern":
    "Die Zusammenfassung folgt nicht dem vorgegebenen Muster.",
  "chat.jira.outcome.rule.section-missing": "In der Beschreibung fehlt der Abschnitt „{subject}“.",
  "chat.jira.outcome.rule.section-empty": "Der Abschnitt „{subject}“ ist leer.",
  "chat.jira.outcome.rule.field-missing": "Das Feld „{subject}“ ist erforderlich.",
  "chat.jira.outcome.rule.field-unavailable":
    "Das Feld „{subject}“ gibt es in diesem Jira-Projekt nicht.",
  "chat.jira.outcome.rule.label-missing": "Das Label „{subject}“ ist erforderlich.",
  "chat.jira.outcome.rule.label-pattern":
    "Das Label „{subject}“ folgt nicht dem vorgegebenen Muster.",
  "chat.jira.outcome.rule.label-count": "Der Vorgang hat zu wenige Labels.",
  "chat.jira.outcome.rule.parent-missing":
    "Der Vorgang braucht einen übergeordneten Vorgang ({subject}).",
  "chat.jira.outcome.rule.template-unreadable":
    "Die Vorlage „{subject}“ konnte nicht gelesen werden.",
  "chat.jira.outcome.rule.template-missing":
    "Für den Vorgangstyp „{subject}“ gibt es keine Vorlage, deshalb wurde nichts angelegt. Öffne Skills, wähle „Aus Projekt vorschlagen“, prüfe und speichere die Vorlage und frage dann erneut.",
  "chat.jira.outcome.rule.template-not-activated":
    "Für „{subject}“ gibt es nur Regeln für den Wechsel in einen Status, deshalb wurde nichts angelegt. Öffne Skills, wähle „Aus Projekt vorschlagen“, prüfe und speichere eine Vorlage zum Anlegen und frage dann erneut.",
  "chat.jira.outcome.rule.template-binding-unresolved":
    "Die Vorlage „{subject}“ nennt einen Vorgangstyp oder einen Status, den dieses Jira dir nicht zeigt, deshalb wurde nichts geändert. Öffne die Vorlage in Skills, schreibe ihn so, wie dieses Jira ihn dir zeigt, und speichere sie, oder bitte die Autorin oder den Autor, sie gegen Jira zu prüfen. Frage dann erneut.",
  "chat.jira.outcome.templateNotices":
    "Die Änderung wurde vorgenommen. Der Vorgang verletzt bereits diese Vorlagenregeln in Feldern, die diese Änderung nicht berührt hat. Bitte Keiko, sie zu beheben, oder korrigiere sie in Jira.",
  "chat.jira.outcome.failure.releaseScope":
    "Anhänge gehören nicht zu diesem Release, deshalb wurde in Jira nichts geändert. Beschreibe die Datei stattdessen in einem Kommentar oder füge sie direkt in Jira hinzu.",
  "chat.jira.failure.unavailable":
    "Diese Anfrage ist nicht mehr verfügbar. Sie wurde bereits entschieden, ist abgelaufen oder wurde zurückgezogen. Lade den Chat neu und prüfe den Stand in Jira.",
  "chat.jira.failure.invalid":
    "Keiko konnte das so nicht annehmen. Prüfe die Eingaben und versuche es noch einmal.",
  "chat.jira.failure.tooLarge":
    "Das ist zu groß zum Senden. Verkleinere die Auswahl und versuche es noch einmal.",
  "chat.jira.failure.connection":
    "Die Jira-Verbindung ist nicht bereit. Öffne das Fenster Knowledge Pods und verifiziere die Verbindung.",
  "chat.jira.failure.authentication":
    "Jira hat das Token dieser Verbindung abgelehnt. Öffne das Fenster Knowledge Pods und ersetze das Token am Jira Pod.",
  "chat.jira.failure.unsupportedVersion":
    "Diese Jira-Version wird nicht unterstützt: Keiko benötigt Jira Data Center 10.3.0 oder neuer. Aktualisiere Jira oder wähle einen anderen Jira Pod.",
  "chat.jira.tool": "Jira-Aktion",
  "chat.jira.catalog.discover": "Jira-Aktionen finden",
  "chat.jira.catalog.describe": "Jira-Aktionen auswählen",
  "chat.jira.catalog.found": "Keiko hat nachgesehen, welche Jira-Aktionen passen.",
  "chat.jira.catalog.selected": "Aktionsauswahl aktualisiert",
  "chat.jira.catalog.invalidArguments":
    "Die Jira-Aktionsauswahl war ungültig. Suche verfügbare Aktionen und wähle sie erneut aus.",
  "chat.jira.complete": "Abgeschlossen",
  "chat.jira.running": "Wird ausgeführt",
  "chat.jira.unavailable": "Konnte nicht abgeschlossen werden",
  "chat.jira.batch.refused.noRequirements": "Keine Anforderung passte zur Auswahl",
  "chat.jira.batch.refused.noKnowledgePod":
    "An diesen Chat ist kein Knowledge Pod mit Anforderungen angehängt",
  "chat.jira.batch.refused.projectNotFound": "Projekt nicht gefunden",
  "chat.jira.batch.refused.noUsableIssueType":
    "Kein Vorgangstyp zum Entwerfen in diesem Projekt verfügbar",
  "chat.jira.batch.refused.issueTypeNotFound": "Vorgangstyp in diesem Projekt nicht verfügbar",
  "chat.jira.batch.refused.requirementsAmbiguous":
    "Dieselben Anforderungs-IDs stehen in Dokumenten mit unterschiedlichem Inhalt. Nenne das Dokument, aus dem entworfen werden soll",
  "chat.jira.batch.refused.requirementsCut":
    "Zu viele Anforderungen auf einmal. Grenze die Auswahl ein",
  "chat.jira.batch.refused.scopeUnavailable":
    "Der angehängte Knowledge Pod kann nicht gelesen werden",
  "chat.jira.batch.refused.templateUnavailable":
    "Die Vorlagenregeln des Projekts konnten nicht aus Jira gelesen werden",
  "chat.jira.batch.refused.modelUnavailable": "Für das Entwerfen ist kein Modell verfügbar",
  "chat.jira.batch.refused.budgetUnavailable": "Das Kontingent für diese Anfrage ist aufgebraucht",
  "chat.jira.batch.refused.unsupportedDeployment":
    "Das Entwerfen aus Anforderungen braucht eine Jira-Data-Center-Verbindung",
  "chat.jira.batch.refused.draftUnavailable":
    "Der frühere Entwurf ist abgelaufen. Das Entwerfen beginnt neu",
  "chat.jira.batch.refused.draftMismatch":
    "Der Entwurf gehört zu einem anderen Projekt oder Vorgangstyp",
  "chat.jira.batch.refused.invalidInput": "Die Anfrage zum Entwerfen war unvollständig",
  "chat.jira.batch.stopped.rulesRejected":
    "Die entworfenen Vorgänge erfüllten die Vorlagenregeln des Projekts nicht",
  "chat.jira.batch.stopped.stageFailed": "Jira hat den Entwurf nicht angenommen",
  "chat.jira.batch.stopped.callLimit":
    "Das Kontingent an Modellaufrufen für diese Anfrage ist aufgebraucht",
  "chat.jira.batch.stopped.modelFailed": "Das Modell hat keine verwendbaren Entwürfe geliefert",
  "chat.jira.batch.stopped.deadline":
    "Die Zeit ist abgelaufen. Die übrigen Anforderungen können in einem zweiten Lauf entworfen werden",
  "chat.jira.batch.stopped.tooLarge": "Der Bestand ist größer, als ein Entwurf fassen kann",
  "chat.jira.batch.stopped.nothingDrafted": "Es wurde nichts entworfen",
  "damagedData.title.chats": "Deine Chats und Projekte waren nicht lesbar",
  "damagedData.title.knowledge": "Deine Knowledge Pods waren nicht lesbar",
  "damagedData.title.memory": "Deine Erinnerungen waren nicht lesbar",
  "damagedData.happened":
    "Keiko hat die Datei am {date} beschädigt vorgefunden und beiseitegelegt.",
  "damagedData.original": "Gelöscht wurde nichts, das Original liegt hier:",
  "damagedData.originals": "Gelöscht wurde nichts, die Originale liegen hier:",
  "damagedData.next":
    "Wenn du eine Sicherung deines Keiko-Datenordners hast, beende Keiko, spiele sie zurück und starte neu. Sonst behalte das Original und frage deinen Support.",
  "registryLogin.title": "Deine Paketquelle verwendet HTTP",
  "registryLogin.body":
    "Deine Anmeldedaten werden im internen Netzwerk unverschlüsselt übertragen. Stelle die Adresse der Paketquelle auf HTTPS um.",
  "registryLogin.refused": "Die Anmeldung bei der Paketquelle erfordert HTTPS",
  "registryLogin.next":
    "Keiko hat die Anfrage gestoppt. Stelle die Adresse der Paketquelle auf HTTPS um.",
  "registryLogin.close": "Hinweis zur Paketquelle schließen",
  "damagedData.close": "Meldung schließen",
  "browserApproval.title": "Diesen Browser verbinden",
  "browserApproval.close": "Schließen",
  "browserApproval.notice":
    "Verbinde diesen Browser, um private Entwürfe zu speichern und geschützte Funktionen zu verwenden.",
  "browserApproval.launchNotice": "Keiko öffnet ein verbundenes Fenster in diesem Browser.",
  "browserApproval.restarted":
    "Keiko wurde neu gestartet, deshalb muss dieser Browser erneut verbunden werden. Wähle „Browser verbinden“. Nach einem unterbrochenen Lauf musst du möglicherweise bis zu einer Minute warten und es erneut versuchen. Deine Chats bleiben erhalten. Noch nicht Gesendetes bleibt in diesem Fenster. Ein Browser, den du unter Einstellungen → Sicherheit → Browser-Freigaben gemerkt hast, verbindet sich von selbst wieder.",
  "browserApproval.restartedCompact":
    "Keiko wurde neu gestartet. Verbinde erneut; deine Chats bleiben erhalten.",
  "browserApproval.launchFailed":
    "Keiko konnte diesen Browser nicht verbinden. Versuche es erneut oder öffne Keiko über den Starter.",
  "browserApproval.launchOpenedElsewhere":
    "Keiko hat die Verbindung in einem neuen Browserfenster oder Tab geöffnet. Falls sie in einem anderen Browser oder Profil erschienen ist, mach dort weiter.",
  "browserApproval.short.notConnected": "Nicht verbunden",
  "browserApproval.short.restarted": "Keiko wurde neu gestartet",
  "browserApproval.short.failed": "Verbindung nicht bestätigt",
  "browserApproval.short.launchFailed": "Verbindung fehlgeschlagen",
  "browserApproval.short.launchOpenedElsewhere": "Anderswo geöffnet",
  "browserApproval.heldByRun":
    "Solange ein Lauf mit Shell oder eine Projektprüfung ohne Sandbox arbeitet, verbindet Keiko keinen neuen Browser. Mach im bereits verbundenen Browser weiter oder versuch es nach dem Abschluss erneut. Ein Lauf mit Shell zählt auch nach seinem Ende noch eine Weile. Ist kein Browser mehr verbunden oder lehnt Keiko dauerhaft ab, starte Keiko neu. Deine Dateien bleiben erhalten. Warte nach dem Neustart bis zu einer Minute und versuch es erneut. Vom Lauf gestartete Programme können weiterarbeiten. Prüfe den Task-Manager oder starte Windows neu.",
  "browserApproval.heldByRunCompact": "Neue Browser können sich noch nicht verbinden.",
  "browserApproval.open": "Browser verbinden",
  "browserApproval.description":
    "Gib diesen Browser über einen Browser frei, der bereits mit dieser Keiko-Installation verbunden ist.",
  "browserApproval.launcherFallback":
    "Du kannst Keiko auch über den Launcher öffnen, um einen Browser zu verbinden.",
  "browserApproval.remember": "Diesem Browser auf dieser Installation bis zu 30 Tage vertrauen",
  "browserApproval.request": "Freigabe anfordern",
  "browserApproval.working": "Verbindung wird hergestellt…",
  "browserApproval.compare":
    "Vergleiche diesen Code mit der Anfrage in deinem verbundenen Browser.",
  "browserApproval.code": "Browser-Vergleichscode",
  "browserApproval.instructions":
    "Öffne im verbundenen Browser Einstellungen → Sicherheit → Browser-Freigaben. Gib nur die Anfrage frei, deren Code mit diesem übereinstimmt.",
  "browserApproval.expiresSoon":
    "Diese Anfrage läuft nach fünf Minuten ab. Lass dieses Fenster geöffnet, bis die Freigabe abgeschlossen ist.",
  "browserApproval.waiting": "Warten auf Freigabe…",
  "browserApproval.failed":
    "Die Browser-Verbindung konnte nicht bestätigt werden. Versuche es erneut, ohne ungespeicherte Arbeit zu schließen.",
  "browserApproval.retry": "Erneut versuchen",
  "browserApproval.unavailable":
    "Dieser Browser konnte nicht verbunden werden. Versuche es erneut oder öffne Keiko über den Launcher.",
  "browserApproval.expired":
    "Diese Anfrage ist nicht mehr verfügbar. Erstelle eine neue Anfrage, falls dieser Browser noch eine Freigabe benötigt.",
  "browserApproval.success.session": "Dieser Browser ist für die aktuelle Sitzung verbunden.",
  "browserApproval.success.stored":
    "Dieser Browser ist verbunden. Sein freigegebener Schlüssel wurde in diesem Browserprofil für weitere Verbindungen gespeichert, bis die Freigabe abläuft oder widerrufen wird.",
  "browserApproval.success.unconfirmed":
    "Dieser Browser ist für die aktuelle Sitzung verbunden. Das Speichern für spätere Verbindungen konnte nicht bestätigt werden.",
  "browserApproval.manage": "Browser-Freigaben",
  "browserApproval.manageDescription":
    "Gib nur Anfragen frei, die du selbst gestartet hast, und vergleiche vorher beide Codes. Ein Widerruf beendet auch die zugehörigen aktiven Sitzungen.",
  "browserApproval.refresh": "Aktualisieren",
  "browserApproval.pendingRequests": "Offene Anfragen",
  "browserApproval.noRequests": "Keine offenen Anfragen.",
  "browserApproval.approvals": "Freigegebene Browser",
  "browserApproval.noApprovals": "Keine Browser-Freigaben.",
  "browserApproval.managementUnavailable":
    "Verbinde diesen Browser, bevor du andere Browser-Freigaben verwaltest.",
  "browserApproval.compared":
    "Ich habe die Codes in beiden Browsern verglichen; sie stimmen überein",
  "browserApproval.allowOnce": "Diese Sitzung erlauben",
  "browserApproval.allowRemembered": "Erlauben und bis zu 30 Tage vertrauen",
  "browserApproval.remembered": "Gespeicherte Browser-Freigabe",
  "browserApproval.sessionOnly": "Sitzungsfreigabe",
  "browserApproval.fingerprint": "Schlüssel-Fingerabdruck: {fingerprint}",
  "browserApproval.expires": "Läuft ab: {time}",
  "browserApproval.lastUsed": "Zuletzt verwendet: {time}",
  "browserApproval.revoke": "Freigabe widerrufen",
  "browserApproval.forget": "Gespeicherte Verbindung dieses Browsers vergessen",
  "browserApproval.forgetDescription":
    "Vergiss automatische Verbindungen aus diesem Browserprofil. Um auch aktive Sitzungen zu beenden, widerrufe die Freigabe unten.",
  "browserApproval.forgotten":
    "Die gespeicherte Verbindung wurde aus diesem Browserprofil entfernt. Die aktuelle Sitzung und die Freigabe auf dem Server bleiben bestehen.",
  "updates.notice.aria": "Keiko-Update-Hinweis",
  "updates.status.portableSetupRequired": "Portable Setup erforderlich",
  "updates.status.portableUpdateUnavailable": "Updates in der App nicht verfügbar",
  "updates.versionPortableUpdateUnavailable":
    "Aktuell {current}; diese Installation unterstützt keine Updates in der App.",
  "updates.portableUpdateUnavailable.body":
    "Dieses Windows-Paket kann sich nicht selbst aktualisieren. Du kannst Keiko weiter nutzen; eine erneute Einrichtung aktiviert keine Updates in der App.",
  "updates.portableUpdateUnavailable.guidance":
    "Nutze diese Version weiter. Lies vor einem Update die Windows-Anleitung der neueren Veröffentlichung.",
  "updates.portableUpdateUnavailable.releases": "Offizielle Veröffentlichungen ansehen",
  "updates.check.portableUpdateUnavailable":
    "Gerade geprüft. Dieses Windows-Paket kann sich weiterhin nicht selbst aktualisieren; eine erneute Einrichtung aktiviert keine Updates in der App.",
  "updates.portableArchiveRetired.body":
    "Keiko wird nicht mehr als Linux-Archiv veröffentlicht. Diese Installation bekommt keine Updates mehr.",
  "updates.portableArchiveRetired.guidance":
    "Installiere Keiko über npm, um weiter Updates zu bekommen; unter Linux ist dort keine Coding Workbench enthalten. Bis dahin kannst du diese Version weiter nutzen.",
  "updates.check.portableArchiveRetired":
    "Gerade geprüft. Linux-Archive werden nicht mehr veröffentlicht; installiere Keiko über npm, um Updates zu bekommen.",
  "updates.status.portableExternallyManaged": "Updates werden durch deine Organisation verwaltet",
  "updates.notice.title": "Update verfügbar",
  "updates.notice.criticalTitle": "Kritisches Update verfügbar",
  "updates.notice.releaseUnavailableTitle": "Update-Prüfung nicht verfügbar",
  "updates.notice.body":
    "Version {version} kann geprüft werden. Keiko installiert sie nicht automatisch.",
  "updates.notice.releaseUnavailableBody":
    "Keiko konnte die Update-Download-Informationen gerade nicht prüfen. Es wird nichts installiert.",
  "updates.notice.portableBody":
    "Version {version} ist bereit. Öffne Updates und klicke auf Update, wenn du bereit bist.",
  "updates.notice.portableSetupBody":
    "Portable Setup ist erforderlich, bevor Keiko App-interne Updates nutzen kann.",
  "updates.notice.portableExternallyManagedBody":
    "Diese Keiko-Installation wird außerhalb der App verwaltet. Öffne Updates für Details.",
  "updates.notice.review": "Update prüfen",
  "updates.notice.actionTitle": "Update-Einstellungen prüfen",
  "updates.notice.actionBody":
    "Öffne Updates, um die erforderliche Aktion zu prüfen. Eine neuere Version wurde nicht bestätigt.",
  "updates.notice.reviewDetails": "Details prüfen",
  "updates.notice.notNow": "Nicht jetzt",
  "chat.draft.attachmentsUnsaved":
    "Sende oder entferne die vorgemerkten Anhänge, bevor du diesen Chat schließt. Sie sind noch nicht gespeichert.",
  "chat.draft.loading": "Gespeicherter Entwurf wird geladen…",
  "chat.draft.saved": "Entwurf privat gespeichert.",
  "chat.draft.unsaved": "Die Änderungen am Entwurf sind noch nicht gespeichert.",
  "chat.draft.saving": "Entwurf wird gespeichert…",
  "chat.draft.unavailable":
    "Dieser Entwurf ist noch nicht gespeichert. Lass dieses Fenster geöffnet.",
  "chat.draft.loadFailed":
    "Der gespeicherte Entwurf konnte nicht geladen werden. Versuche es erneut.",
  "chat.draft.loadFailedUnsaved":
    "Der gespeicherte Entwurf konnte nicht geladen werden. Deine Änderungen sind noch nicht gespeichert. Lass dieses Fenster geöffnet und versuche es erneut.",
  "chat.draft.failed":
    "Dieser Entwurf konnte nicht gespeichert werden. Lass dieses Fenster geöffnet und versuche es erneut.",
  "chat.draft.readOnly":
    "Keiko kann nicht in den Keiko-Datenordner schreiben. Lass dieses Fenster offen. Erlaube deinem Konto, dort zu schreiben, und versuche es erneut.",
  "chat.draft.diskFull":
    "Die Festplatte dieses Computers ist voll. Lass dieses Fenster geöffnet, gib Speicherplatz frei und versuche es erneut.",
  "chat.draft.awaitsBrowser": "Dein Entwurf bleibt in diesem Fenster.",
  "jiraWait.openPods": "Knowledge Pods öffnen",
  "browserApproval.connectToSend": "Browser verbinden, um zu senden",
  "browserApproval.connectToContinue": "Browser verbinden, um fortzufahren",
  "browserApproval.notConnected": "Dieser Browser ist nicht verbunden.",
  "chat.answerEnded.connect":
    "Die Verbindung dieses Browsers ist abgelaufen oder wurde beendet. Verbinde ihn neu und stell deine Frage noch einmal.",
  "chat.answerEnded.connected":
    "Die Verbindung dieses Browsers ist abgelaufen oder wurde beendet. Er ist jetzt wieder verbunden. Stell deine Frage noch einmal.",
  "chat.draft.title.notSaved": "Entwurf nicht gespeichert",
  "chat.draft.title.notLoaded": "Gespeicherter Entwurf nicht geladen",
  "chat.draft.title.conflict": "Wähle, welchen Entwurf du behältst",
  "chat.grounding.sourceUpdatePendingTitle": "Verbundene Quellen werden aktualisiert",
  "chat.grounding.sourceUpdateFailedTitle": "Quellen nicht aktualisiert",
  "chat.draft.tooLarge":
    "Dieser Entwurf ist zu lang zum Speichern. Kürze ihn, um deine Änderungen zu speichern.",
  "chat.draft.conflict":
    "Es gibt zwei Versionen dieses Entwurfs. Behalte deine Änderungen oder verwende den gespeicherten Entwurf.",
  "chat.draft.retry": "Erneut speichern",
  "chat.draft.retryLoad": "Entwurf erneut laden",
  "chat.draft.keepLocal": "Diesen Entwurf behalten",
  "chat.draft.useSaved": "Gespeicherten Entwurf verwenden",
  "chat.skills.sendBlocked":
    "Öffne Skills und wähle einen verfügbaren Skill oder entferne die aktuelle Auswahl, bevor du sendest.",
  "chat.skills.author.title": "Aus Dokument oder Text erstellen",
  "chat.skills.author.description":
    "Füge das vollständige Konzept ein oder lade eine Textdatei. Keiko erstellt mit dem ausgewählten Chat-Modell einen privaten, bearbeitbaren Entwurf.",
  "chat.skills.author.file": "Quelldatei (.md oder .txt)",
  "chat.skills.author.source": "Quelltext",
  "chat.skills.author.generate": "Entwurf erstellen",
  "chat.skills.author.generating": "Entwurf wird erstellt…",
  "chat.skills.author.modelRequired": "Wähle zuerst ein Chat-Modell aus.",
  "chat.skills.author.sourceError":
    "Verwende vollständigen UTF-8-Text mit höchstens 100.000 Zeichen und 128 KiB. Dateien müssen .md oder .txt sein.",
  "chat.skills.author.generationError":
    "Es wurde kein vollständiger Skill-Entwurf geliefert. Prüfe das gewählte Modell und den Gateway, kürze bei Bedarf den Quelltext und versuche es erneut.",

  "chat.skills.jira.title": "Jira-Vorlagen",
  "chat.skills.jira.description": "Gelten automatisch für jede Jira-Änderung durch Keiko.",
  "chat.skills.jira.pod": "Jira Pod",
  "chat.skills.jira.podRequired":
    "Verbinde einen bereiten Jira Pod, um eine Vorlage zu prüfen oder vorzuschlagen.",
  "chat.skills.jira.empty": "Noch keine Jira-Vorlagen gespeichert.",
  "chat.skills.jira.starter.title": "Jira-Startvorlagen",
  "chat.skills.jira.starter.connect":
    "Aktiviere einen Jira Pod, um die Startvorlagen zu verwenden.",
  "chat.skills.jira.starter.edit":
    "Öffne eine Startvorlage und wähle im Editor das Projekt und den Vorgangstyp.",
  "chat.skills.jira.form.title": "Jira-Metadaten",
  "chat.skills.jira.form.project": "Jira-Projekt",
  "chat.skills.jira.form.issueType": "Vorgangstyp",
  "chat.skills.jira.form.chooseProject": "Projekt auswählen",
  "chat.skills.jira.form.chooseType": "Vorgangstyp auswählen",
  "chat.skills.jira.form.projectHelp": "Wähle das Projekt, für das die Vorlage gilt.",
  "chat.skills.jira.form.typeHelp":
    "Die Liste zeigt die Jira-Namen der Vorgangstypen im gewählten Projekt.",
  "chat.skills.jira.form.unmatchedType":
    "Jira konnte „{subject}“ nicht zuordnen. Wähle den passenden Typ aus der Liste.",
  "chat.skills.jira.form.connect":
    "Verbinde einen Jira Pod, um Projekte und Vorgangstypen zu laden.",
  "chat.skills.jira.form.loading": "Wird aus Jira geladen …",
  "chat.skills.jira.form.empty": "Jira hat keine Auswahlwerte geliefert.",
  "chat.skills.jira.form.projectMissing":
    "Der Jira Pod konnte das gewählte Projekt nicht öffnen oder finden.",
  "chat.skills.jira.form.readFailed": "Die Auswahlwerte konnten nicht aus Jira geladen werden.",
  "chat.skills.jira.form.detailsUnavailable":
    "Einige Felder oder Status konnten nicht aus Jira gelesen werden.",
  "chat.skills.jira.form.retry": "Erneut versuchen",
  "chat.skills.jira.form.rules": "Vorlagenregeln",
  "chat.skills.jira.form.onWrite": "Beim Anlegen und Bearbeiten anwenden",
  "chat.skills.jira.form.activationRequired": "Wähle, wann diese Vorlage angewendet wird.",
  "chat.skills.jira.form.addStatus": "Beim Wechsel in einen Status anwenden",
  "chat.skills.jira.form.anyStatus": "Jeder Statuswechsel",
  "chat.skills.jira.form.statusHelp":
    "Wähle den Zielstatus, bei dessen Eintritt Keiko die Regeln prüft.",
  "chat.skills.jira.form.addField": "Pflichtfeld hinzufügen",
  "chat.skills.jira.form.selectForFields": "Wähle einen Vorgangstyp, um seine Felder zu laden.",
  "chat.skills.jira.form.fieldsHelp": "Wähle die Felder, die diese Vorlage voraussetzt.",
  "chat.skills.jira.form.requiredByJira": "{subject} (Jira-Pflichtfeld)",
  "chat.skills.jira.form.choose": "Option auswählen",
  "chat.skills.jira.form.remove": "{subject} entfernen",
  "chat.skills.jira.form.notOffered": "{subject} (für diesen Vorgangstyp nicht angeboten)",
  "chat.skills.jira.form.sharedName":
    "{subject} (mehrere Felder heißen so; schreibe die ID in die Metadaten, um es zu verwenden)",
  "chat.skills.jira.form.statusNotChoosable":
    "{subject} (ein rein numerischer Statusname lässt sich hier nicht wählen)",
  "chat.skills.jira.form.statusShared":
    "{subject} (mehrere Status heißen so; schreibe ihn in die Metadaten, um ihn zu verwenden)",
  "chat.skills.jira.form.typeNotPortable":
    "{subject} (für diesen Typ gibt es keinen eindeutigen Namen; schreibe ihn in die Metadaten, um ihn zu verwenden)",
  "chat.skills.jira.form.instanceLocalName":
    "{subject} (eine instanzlokale ID, kein übertragbarer Name; schreibe sie in die Metadaten, um sie zu verwenden)",
  "chat.skills.jira.form.rulesInvalid":
    "Der Metadatentext lässt sich gerade nicht als Vorlage lesen, deshalb lassen sich die Regeln hier nicht ändern; korrigiere zuerst den Metadatentext.",
  "chat.skills.jira.form.rulesLocked":
    "Die Regeln sind an ein Jira gebunden, das gerade nicht lesbar ist; ändere sie im Metadatentext oder verbinde dich erneut.",
  "chat.skills.jira.form.fieldCatalogUnknown":
    "{subject} (die vollständige Feldliste von Jira ließ sich nicht lesen, der Name lässt sich nicht prüfen; schreibe ihn in die Metadaten, um ihn zu verwenden)",
  "chat.skills.jira.form.invalid":
    "Korrigiere die Regeln im Text darunter; die Auswahl folgt wieder, sobald sie stimmen.",
  "chat.skills.jira.starter.epic":
    "## Ziel\n\nBeschreibe das Ziel des Epics.\n\n## Umfang\n\nListe die enthaltenen Arbeiten auf.\n\n## Akzeptanzkriterien\n\nBeschreibe, wie sich überprüfen lässt, ob das Ziel erreicht wurde.",
  "chat.skills.jira.starter.issue":
    "## Beschreibung\n\nBeschreibe, was zu tun ist und warum.\n\n## Akzeptanzkriterien\n\nListe die Bedingungen für den Abschluss auf.",
  "chat.skills.jira.starter.bug":
    "## Schritte zur Reproduktion\n\nNenne die Schritte und die betroffene Version oder Umgebung.\n\n## Erwartetes Verhalten\n\nBeschreibe, was passieren sollte.\n\n## Tatsächliches Verhalten\n\nBeschreibe, was passiert.",
  "chat.skills.jira.invalid": "Muss korrigiert werden",
  "chat.skills.jira.checking": "Wird mit Jira abgeglichen …",
  "chat.skills.jira.checkFailed": "Konnte gerade nicht mit Jira abgeglichen werden.",
  "chat.skills.jira.notApplied": "Nicht angewendet: {reasons}",
  "chat.skills.jira.valid": "Passt zu Jira.",
  "chat.skills.jira.partial": "Passt zu Jira; {checks} waren nicht lesbar.",
  "chat.skills.jira.check.project": "Projektangaben",
  "chat.skills.jira.check.fields": "Felder",
  "chat.skills.jira.check.linkTypes": "Verknüpfungstypen",
  "chat.skills.jira.check.transitions": "Workflow-Status",
  "chat.skills.jira.finding.unknown-project":
    "Das Projekt {subject} existiert nicht oder ist nicht sichtbar.",
  "chat.skills.jira.finding.unknown-issue-type":
    "Jira konnte „{subject}“ keinem Vorgangstyp in diesem Projekt zuordnen. Wähle den Vorgangstyp in den Jira-Metadaten.",
  "chat.skills.jira.finding.unknown-field":
    "Das Feld {subject} existiert nicht. Davon betroffene Schreibvorgänge werden abgelehnt.",
  "chat.skills.jira.finding.ambiguous-field":
    "Mehrere Felder heißen {subject}. Verwende die Feld-ID, um eindeutig zu sein.",
  "chat.skills.jira.finding.unknown-link-type": "Der Verknüpfungstyp {subject} existiert nicht.",
  "chat.skills.jira.finding.unknown-transition-target":
    "{subject} ist kein Status des Projekts. Ein Übergangsname lässt sich nicht sprachübergreifend verbinden: Nenne den Zielstatus so, wie dieses Jira ihn zeigt, dann gilt die Regel für alle.",
  "chat.skills.jira.finding.wrong-parent-field":
    "Das Eltern-Feld verknüpft diesen Vorgangstyp hier nicht mit seinem Elternvorgang: {subject}. Davon betroffene Schreibvorgänge lassen sich nicht erfüllen.",
  "chat.skills.jira.projectKey": "Projektschlüssel",
  "chat.skills.jira.propose": "Aus Projekt vorschlagen",
  "chat.skills.jira.proposeTitle": "Vorlage aus einem Jira-Projekt erstellen",
  "chat.skills.jira.proposing": "Projekt wird gelesen…",
  "chat.skills.jira.proposalCount":
    "{types} Vorgangstypen: {proposals} mit Vorschlag, {without} ohne.",
  "chat.skills.jira.withoutProposalLine": "{issueType}: {reason}",
  "chat.skills.jira.withoutProposal.nothing-to-learn":
    "Von diesem Typ gibt es noch keine Vorgänge, aus denen sich etwas ableiten lässt.",
  "chat.skills.jira.withoutProposal.template-invalid":
    "Die abgeleitete Vorlage war nicht gültig, deshalb gibt es keinen Vorschlag.",
  "chat.skills.jira.withoutProposal.jira-unavailable":
    "Jira hat für diesen Typ nicht geantwortet. Versuch es noch einmal.",
  "chat.skills.jira.withoutProposal.beyond-limit":
    "Nicht geprüft: Das Projekt hat mehr Vorgangstypen, als ein Vorschlagslauf abdeckt.",
  "chat.skills.jira.withoutProposalMore": "und {count} weitere ohne Vorschlag.",
  "chat.skills.jira.partial.required-fields-unavailable":
    "Jira hat für die Pflichtfelder dieses Typs nicht geantwortet; prüf sie, bevor du speicherst.",
  "chat.skills.jira.partial.samples-unavailable":
    "Jira hat für die Beispielvorgänge dieses Typs nicht geantwortet; prüf die Abschnitte, bevor du speicherst.",
  "chat.skills.jira.proposalNone": "Aus diesem Projekt ließ sich keine Vorlage ableiten.",
  "chat.skills.jira.proposalTitle": "Vorschlag für {issueType} ({count} Vorgänge geprüft)",
  "chat.skills.jira.error":
    "Jira oder die Vorlagenbibliothek konnte nicht gelesen werden, die Einhaltung wurde nicht geprüft. Prüfe den Pod und versuche es erneut.",
  "composer.menu.title": "Hinzufügen und mehr",
  "composer.menu.active": "Hinzufügen und mehr. Aktiv: {items}",
  "chat.skills.title": "Skills",
  "chat.skills.chat.title": "Chat-Skills",
  "chat.skills.sessionRequired":
    "Schließe diesen Dialog, wähle „Browser verbinden“ und öffne Skills erneut, um private Skills zu verwalten. Chat bleibt ohne Skill verfügbar.",
  "chat.skills.close": "Skills schließen",
  "chat.skills.description":
    "Schreibe, importiere und verwalte die Anweisungen, denen Keiko folgt.",
  "chat.skills.protected":
    "Gilt für jede neue Nachricht. Skill-Anweisungen zählen zum Kontext und bleiben beim Kompaktieren des Gesprächs vollständig erhalten.",
  "chat.skills.remove": "Skill aus diesem Chat entfernen",
  "chat.skills.unavailable": "Ausgewählter Skill nicht verfügbar",
  "chat.skills.requestError":
    "Skills konnten nicht aktualisiert werden. Auswahl neu laden und erneut versuchen.",
  "chat.skills.connectionRequired":
    "Wähle „Browser verbinden“, um Skills neu zu laden und fortzufahren. Deine Auswahl bleibt erhalten.",
  "chat.skills.upload": "Markdown hochladen (.md, bis 128 KiB)",
  "chat.skills.retry": "Neu laden",
  "chat.skills.refusal.template-marker-misplaced":
    "Die Einstellungen der Vorlage stehen nicht ganz oben in der Datei. Beginne die Datei mit einer Zeile, die nur --- enthält, und setze die Einstellungen direkt darunter.",
  "chat.skills.refusal.template-not-a-template":
    "Das ist keine gültige Jira-Vorlage. Setze ihre Einstellungen an den Anfang der Datei, zwischen zwei Zeilen, die nur --- enthalten.",
  "chat.skills.refusal.template-front-matter-unterminated":
    "Die Einstellungen am Dateianfang sind nicht abgeschlossen. Füge nach der letzten Einstellung eine Zeile ein, die nur --- enthält.",
  "chat.skills.refusal.template-malformed-line":
    "Eine Zeile bei den Einstellungen am Dateianfang ist nicht als „Name: Wert“ geschrieben, zum Beispiel „project: REQ“. Korrigiere diese Zeile.",
  "chat.skills.refusal.template-unknown-key":
    "Bei den Einstellungen am Dateianfang steht ein Name, den Keiko nicht kennt. Entferne die Zeile oder korrigiere den Namen.",
  "chat.skills.refusal.template-duplicate-key":
    "Dieselbe Einstellung steht zweimal am Dateianfang. Behalte nur eine der beiden Zeilen.",
  "chat.skills.refusal.template-missing-key":
    "Am Dateianfang fehlt eine Pflichteinstellung, zum Beispiel project oder issueType. Ergänze sie.",
  "chat.skills.refusal.template-invalid-value":
    "Eine Einstellung am Dateianfang hat einen Wert, den Keiko nicht verwenden kann, zum Beispiel eine falsche Zahl oder eine falsch geschriebene Option. Prüfe die Schreibweise.",
  "chat.skills.refusal.template-limit-exceeded":
    "Die Vorlage hat zu viele Einträge. Eine Liste darf höchstens {listItems} Einträge haben ({activations} bei activateOn), die Vorlage höchstens {sections} Pflichtabschnitte. Entferne einige.",
  "chat.skills.refusal.template-unsafe-pattern":
    "Ein Prüfmuster (der Suchausdruck, gegen den eine Regel einen Text prüft) ist zu kompliziert oder nutzt etwas, das Keiko nicht unterstützt. Nimm ein kürzeres, einfacheres Muster oder schreibe den Text ohne Muster.",
  "chat.skills.refusal.template-no-rules":
    "Die Vorlage verlangt noch nichts. Ergänze mindestens eine Regel, zum Beispiel einen Pflichtabschnitt.",
  "chat.skills.refusal.text-empty":
    "Die Datei enthält noch keinen Text. Schreibe etwas und speichere erneut.",
  "chat.skills.refusal.text-control-characters":
    "Der Text enthält Zeichen, die Keiko nicht speichern kann. Entferne sie und speichere erneut.",
  "chat.skills.refusal.line": "Schau dir Zeile {line} an.",
  "chat.skills.refusal.kept": "Dein Text bleibt im Editor erhalten.",
  "chat.skills.loading": "Skills werden geladen…",
  "chat.skills.empty": "Noch keine Chat-Skills.",
  "chat.skills.fileError": "Wähle eine nicht leere .md-Datei mit maximal 128 KiB.",
  "chat.skills.selected": "In diesem Chat aktiv",
  "chat.skills.export": "Markdown herunterladen",
  "chat.skills.delete": "Löschen",
  "chat.skills.deleteWarning": "Chats mit diesem Skill benötigen anschließend eine neue Auswahl.",
  "chat.skills.confirmDelete": "Skill löschen",
  "chat.skills.cancel": "Abbrechen",
  "chat.skills.library": "Skill-Bibliothek",
  "chat.skills.new": "Neuer Skill",
  "chat.skills.newName": "Neuer Skill",
  "chat.skills.author.short": "Mit KI entwerfen",
  "chat.skills.import": "Importieren",
  "chat.skills.unsaved": "Ungespeicherte Änderungen",
  "chat.skills.discardQuestion": "Diese Datei hat ungespeicherte Änderungen. Verwerfen?",
  "chat.skills.keepEditing": "Weiter bearbeiten",
  "chat.skills.discard": "Änderungen verwerfen",
  "chat.skills.emptyTitle": "Öffne einen Skill oder beginne einen neuen",
  "chat.skills.emptyText": "Wähle einen Skill oder eine Vorlage oder schreibe einen neuen.",
  "chat.skills.untitled": "Unbenannter Skill",
  "chat.skills.editorPlaceholder": "Beschreibe, wie Keiko arbeiten soll …",
  "chat.skills.kind.skill": "Chat-Skill",
  "chat.skills.kind.template": "Jira-Vorlage",
  "chat.skills.notSaved": "Noch nicht gespeichert",
  "chat.skills.save": "Speichern",
  "chat.skills.useInChat": "In diesem Chat verwenden",
  "chat.skills.jira.proposeDescription":
    "Keiko liest aktuelle Vorgänge eines Projekts und schlägt je Vorgangstyp eine Vorlage vor. Jede öffnet sich zur Prüfung im Editor, bevor du sie speicherst.",
  "chat.skills.jira.bind": "Mit diesem Jira verbinden",
  "chat.skills.jira.binding": "Verbinde…",
  "chat.skills.jira.bound": "Mit dem Vorgangstyp „{issueType}“ dieses Jiras verbunden.",
  "chat.skills.jira.boundParents":
    "Mit dem Vorgangstyp „{issueType}“ und {count} erlaubten übergeordneten Typen dieses Jiras verbunden.",
  "chat.skills.jira.validBound": "Passt zu Jira und ist mit dessen Vorgangstypen verbunden.",
  "chat.skills.jira.bindOffer":
    "Passt zu Jira nur über den Namen. Verbinde sie, damit sie auch für Kolleginnen und Kollegen gilt, die Jira in einer anderen Sprache nutzen.",
  "chat.skills.jira.bindAmbiguous":
    "Mehrere Vorgangstypen heißen in diesem Jira „{subject}“, deshalb kann die Vorlage nicht verbunden werden.",
  "chat.skills.jira.bindFailed":
    "Die Vorlage konnte gerade nicht verbunden werden. Versuche es noch einmal.",
  "chat.skills.jira.sharedType":
    "Eine weitere Vorlage gilt auch für diesen Vorgangstyp: Jede Änderung muss beide erfüllen.",
  "chat.skills.jira.bindDead":
    "Diese Vorlage ist mit einem Vorgangstyp verbunden, den es in diesem Projekt nicht mehr gibt („{subject}“), deshalb gilt sie für nichts und blockiert nichts. Ändere den Vorgangstyp oder lösche die Vorlage.",
  "chat.skills.jira.openProposal": "Im Editor öffnen",
  "editor.empty.title": "Projekt öffnen",
  "editor.empty.description":
    "Wähle einen Projektordner aus, um mit der Bearbeitung zu beginnen. Der Editor arbeitet innerhalb des ausgewählten Workspace-Stammverzeichnisses.",
  "editor.empty.selectFolder": "Ordner auswählen…",
  "editor.empty.open": "Öffnen",
  "editor.empty.pathLabel": "Pfad zum Projektordner",
  "editor.empty.pickerTitle": "Projektordner auswählen",
  "editor.empty.dialogBusy": "Ein nativer Dialog ist bereits geöffnet. Schließe ihn zuerst.",
  "editor.empty.pickerUnsupported":
    "Die native Ordnerauswahl ist auf dieser Plattform nicht verfügbar. Gib unten einen Pfad ein.",
  "editor.empty.connectionFailed":
    "Das Projekt konnte nicht verbunden werden. Prüfe den Ordner und versuche es erneut.",
  "editor.empty.workspaceUnavailable":
    "Die gespeicherte Workspace-Identität ist nicht mehr aktuell. Entferne den veralteten Projekteintrag, bevor du diesen Ordner erneut verbindest.",
  "editor.runtime.chooseFile":
    "Wähle im Projektbaum eine Datei aus, um mit der Bearbeitung zu beginnen.",
  "editor.runtime.watchRefresh": "Dateiliste aktualisieren.",
  "editor.runtime.watchInterrupted": "Dateiüberwachung unterbrochen.",
  "editor.runtime.refresh": "Aktualisieren",
  "editor.runtime.details": "Details",
  "editor.actions.more": "Weitere Dateiaktionen",
  "editor.actions.format": "Formatieren",
  "editor.actions.reload": "Neu laden",
  "editor.fileHistory.open": "Dateiverlauf öffnen",
  "editor.fileHistory.dirtyConflict":
    "Nicht gespeicherte Änderungen verhindern die Wiederherstellung. Speichere oder verwirf den aktuellen Puffer zuerst.",
  "editor.localHistoryProtection.savedBrief": "Gespeichert. Dateiverlauf nicht verfügbar.",
  "editor.localHistoryProtection.suppressedBrief": "Ohne Eintrag im Dateiverlauf gespeichert.",
  "editor.outline.kind.file": "Datei",
  "editor.outline.kind.module": "Modul",
  "editor.outline.kind.namespace": "Namensraum",
  "editor.outline.kind.class": "Klasse",
  "editor.outline.kind.method": "Methode",
  "editor.outline.kind.property": "Eigenschaft",
  "editor.outline.kind.field": "Feld",
  "editor.outline.kind.constructor": "Konstruktor",
  "editor.outline.kind.enum": "Aufzählung",
  "editor.outline.kind.interface": "Schnittstelle",
  "editor.outline.kind.function": "Funktion",
  "editor.outline.kind.variable": "Variable",
  "editor.outline.kind.constant": "Konstante",
  "editor.outline.kind.struct": "Struktur",
  "editor.outline.kind.enumMember": "Aufzählungswert",
  "editor.outline.kind.typeParameter": "Typparameter",
  "editor.notice.renameUnavailable": "Umbenennen ist für diese Datei nicht verfügbar.",
  "editor.notice.renamePlaceCursor": "Setze die Einfügemarke auf ein Symbol, um es umzubenennen.",
  "editor.notice.noAnswer": "Keiko hat nicht geantwortet. Versuche es noch einmal.",
  "editor.notice.actionFailed": "Die Aktion wurde nicht abgeschlossen. Versuche es noch einmal.",
  "editor.notice.renameFailed": "Umbenennen fehlgeschlagen.",
  "editor.notice.formatUnavailable": "Formatieren ist für diese Datei nicht verfügbar.",
  "editor.notice.saveNoFile": "Es ist keine Datei zum Speichern geöffnet.",
  "editor.notice.saveRunning": "Es wird bereits gespeichert.",
  "editor.notice.saveLoading": "Die Datei wird noch geladen.",
  "editor.notice.saveNothing": "Es gibt nichts zu speichern.",
  "editor.notice.moreDocuments": "{count} weitere geöffnete Dokumente",
  "editor.notice.compareExternal": "Externe Änderungen vergleichen: {file}",
  "editor.notice.compareRecovered": "Wiederhergestellte Änderungen vergleichen: {file}",
  "editor.external.thisFile": "diese Datei",
  "editor.external.changed": "Die Datei wurde auf dem Datenträger geändert: {file}.",
  "editor.external.changedUnsaved":
    "Die Datei wurde auf dem Datenträger geändert, während du ungespeicherte Änderungen hast: {file}.",
  "editor.external.deleted": "Die Datei wurde auf dem Datenträger gelöscht: {file}.",
  "editor.external.moved": "Die Datei wurde vielleicht verschoben: {file}.",
  "editor.external.movedFrom":
    "Die Datei wurde vielleicht verschoben. Vorher lag sie hier: {file}.",
  "editor.external.behind":
    "Keiko hat vielleicht Änderungen an Dateien verpasst. Aktualisiere, um den aktuellen Stand zu sehen.",
  "editor.external.degraded":
    "Keiko kann die Dateien gerade nicht zuverlässig überwachen. Aktualisiere, um den aktuellen Stand zu sehen.",
  "editor.rename.prompt": "Symbol umbenennen",
  "editor.rename.notLoaded": "{file} gehört zur Umbenennung, ist aber nicht im Editor geöffnet.",
  "editor.rename.unsaved": "{file} gehört zur Umbenennung und hat ungespeicherte Änderungen.",
  "editor.rename.changed": "{file} wurde geändert, nachdem die Umbenennung vorbereitet war.",
  "editor.replace.changed":
    "Die geöffnete Datei stimmt nicht mehr mit der geprüften Vorschau überein.",
  "editor.replace.readOnly": "Die geöffnete Datei ist schreibgeschützt, weil sie sehr groß ist.",
  "editor.replace.failed":
    "Die geprüfte Vorschau ließ sich nicht auf die geöffnete Datei anwenden.",
  "editor.formatOnSave.capped":
    "Das Formatieren beim Speichern hat angehalten, weil nur ein Teil der Datei formatiert zurückkam. Es wurde nichts geschrieben. Schalte es aus, um die Datei unformatiert zu speichern.",
  "editor.formatOnSave.changed":
    "Das Formatieren beim Speichern hat angehalten, weil sich die Datei dabei geändert hat.",
  "editor.formatOnSave.timeout":
    "Das Formatieren beim Speichern hat zu lange gedauert. Speichere noch einmal, sobald das Formatieren verfügbar ist.",
  "editor.formatOnSave.failed": "Formatieren beim Speichern fehlgeschlagen: {reason}",
  "editor.outline.title": "Gliederung",
  "editor.outline.workspaceLabel": "Arbeitsbereichsgliederung",
  "editor.outline.hide": "Gliederungsbereich ausblenden",
  "editor.outline.show": "Gliederungsbereich einblenden",
  "editor.outline.loading": "Symbole werden geladen.",
  "editor.outline.unavailable": "Für diese Datei ist keine Gliederung verfügbar.",
  "editor.outline.empty": "In dieser Datei wurden keine Symbole gefunden.",
  "editor.localHistoryProtection.savedUnprotected":
    "Die Datei wurde gespeichert, aber der lokale Verlauf konnte diese Version nicht schützen.",
  "editor.localHistoryProtection.workspaceUnavailable":
    "Verbinde dieses Projekt erneut. Bearbeite und speichere die Datei danach noch einmal.",
  "editor.localHistoryProtection.filesystemIdentityUnsupported":
    "Verschiebe dieses Projekt auf ein Dateisystem mit stabiler Dateiidentität, bevor du dich auf den lokalen Verlauf verlässt.",
  "editor.localHistoryProtection.historyUnavailable":
    "Speichere erneut, sobald der lokale Verlauf verfügbar ist.",
  "editor.localHistoryProtection.suppressedSecretDetected":
    "Dieser Speichervorgang wurde nicht als Wiederherstellungspunkt gesichert: Der Inhalt scheint ein Secret zu enthalten. Die Wiederherstellung über den lokalen Verlauf ist für diesen Speichervorgang nicht verfügbar.",
  "editor.localHistoryProtection.diagnosticReference": "Diagnosereferenz: {correlationId}",
  "editor.callHierarchy.title": "Aufrufhierarchie",
  "editor.callHierarchy.incoming": "Eingehende Aufrufe",
  "editor.callHierarchy.outgoing": "Ausgehende Aufrufe",
  "editor.callHierarchy.callSite": "Aufrufstelle",
  "editor.callHierarchy.empty": "Für dieses Symbol wurden keine Aufrufe gefunden.",
  "editor.callHierarchy.close": "Aufrufhierarchie schließen",
  "editor.callHierarchy.command": "Aufrufhierarchie anzeigen",
  "editor.fileHistory.title": "Dateiverlauf",
  "editor.fileHistory.close": "Dateiverlauf schließen",
  "editor.fileHistory.listLabel": "Wiederherstellungspunkte der Datei",
  "editor.fileHistory.loading": "Dateiverlauf wird geladen…",
  "editor.fileHistory.empty": "Für diese Datei sind noch keine Wiederherstellungspunkte vorhanden.",
  "editor.fileHistory.unpaired": "Wähle „Browser verbinden“, um den Dateiverlauf zu lesen.",
  "editor.fileHistory.loadFailed": "Der Dateiverlauf konnte nicht geladen werden.",
  "editor.fileHistory.retry": "Erneut versuchen",
  "editor.fileHistory.pruned": "Dieser Wiederherstellungspunkt ist nicht mehr verfügbar.",
  "editor.fileHistory.origin.userSave": "Benutzerspeicherung",
  "editor.fileHistory.origin.agentApply": "Agentenänderung",
  "editor.fileHistory.origin.restore": "Wiederherstellung",
  "editor.fileHistory.pinned": "Angeheftet",
  "editor.fileHistory.pin": "Wiederherstellungspunkt anheften",
  "editor.fileHistory.unpin": "Wiederherstellungspunkt lösen",
  "editor.fileHistory.compareCurrent": "Mit aktueller Version vergleichen",
  "editor.fileHistory.selectCompare": "Für Vergleich auswählen",
  "editor.fileHistory.compareSelected": "Mit Auswahl vergleichen",
  "editor.fileHistory.compareTitle": "Dateiverlauf vergleichen",
  "editor.fileHistory.closeCompare": "Zurück zum Dateiverlauf",
  "editor.fileHistory.restore": "Wiederherstellen",
  "editor.fileHistory.delete": "Löschen",
  "editor.fileHistory.restoreTitle": "Diese Version wiederherstellen?",
  "editor.fileHistory.restoreBody":
    "Die aktuelle Datei wird als Wiederherstellungspunkt gesichert, bevor diese Version mit den normalen Konfliktprüfungen gespeichert wird.",
  "editor.fileHistory.deleteTitle": "Diesen Wiederherstellungspunkt löschen?",
  "editor.fileHistory.deleteBody":
    "Dieser verschlüsselte Wiederherstellungspunkt kann nach dem Löschen nicht wiederhergestellt werden.",
  "editor.fileHistory.confirmRestore": "Version wiederherstellen",
  "editor.fileHistory.confirmDelete": "Wiederherstellungspunkt löschen",
  "editor.fileHistory.cancel": "Abbrechen",
  "editor.fileHistory.restoreFailed": "Die Version wurde nicht wiederhergestellt.",
  "editor.fileHistory.pinFailed": "Der Anheftungsstatus konnte nicht geändert werden.",
  "editor.fileHistory.deleteFailed": "Der Wiederherstellungspunkt konnte nicht gelöscht werden.",
  "editor.fileHistory.sizeDelta": "Größenänderung: {delta}",
  "editor.fileHistory.entryLabel": "{summary}, Wiederherstellungspunkt {sequence}",

  "attachment.rejection.deliveryRefused":
    "Das Bild konnte nicht sicher gespeichert oder für die Übertragung autorisiert werden. Füge es erneut hinzu und versuche es noch einmal.",
  "attachment.cleanupDeferred":
    "Die verschlüsselte lokale Bildkopie konnte jetzt nicht entfernt werden und läuft automatisch ab.",
  "agentRunWidget.workflow.verify": "Verifizieren",
  "agentRunWidget.workflow.explainPlan": "Plan erklären",
  "agentRunWidget.workflow.unitTestGeneration": "Unit-Tests generieren",
  "agentRunWidget.workflow.bugInvestigation": "Fehler untersuchen",
  "agentRunWidget.workflow.fallback": "Agentenlauf",
  "agentRunWidget.event.ready": "SSE-Stream bereit",
  "agentRunWidget.event.runStarted": "{taskType} gestartet",
  "agentRunWidget.event.runCompleted": "Lauf abgeschlossen",
  "agentRunWidget.event.runFailed": "Lauf fehlgeschlagen: {message}",
  "agentRunWidget.event.runCancelled": "Lauf abgebrochen",
  "agentRunWidget.event.stateTransition": "{from} -> {to}",
  "agentRunWidget.event.stateTransitionReason": "{from} -> {to}: {reason}",
  "agentRunWidget.event.modelCallStarted": "Modellaufruf gestartet ({bytes})",
  "agentRunWidget.event.modelCallCompleted": "Modellaufruf abgeschlossen ({tokens} Token)",
  "agentRunWidget.event.modelCallFailed": "Modellaufruf fehlgeschlagen: {message}",
  "agentRunWidget.event.patchProposed": "Patch vorgeschlagen ({bytes})",
  "agentRunWidget.event.verificationPassed": "Verifizierung bestanden: {detail}",
  "agentRunWidget.event.verificationFailed": "Verifizierung fehlgeschlagen: {detail}",
  "agentRunWidget.event.unitTestWorkflowStarted": "Unit-Test-Workflow gestartet",
  "agentRunWidget.event.unitTestModelCallCompleted":
    "Unit-Test-Modellaufruf abgeschlossen ({tokens} Token)",
  "agentRunWidget.event.unitTestVerificationResult": "Unit-Test-Verifizierung {status}",
  "agentRunWidget.event.unitTestWorkflowCompleted": "Unit-Test-Workflow {status}",
  "agentRunWidget.event.unitTestWorkflowFailed": "Unit-Test-Workflow fehlgeschlagen: {message}",
  "agentRunWidget.event.bugInvestigationStarted": "Bug-Untersuchung gestartet",
  "agentRunWidget.event.bugModelCallCompleted": "Bug-Modellaufruf abgeschlossen ({tokens} Token)",
  "agentRunWidget.event.bugRootCauseProposed": "Ursache vorgeschlagen",
  "agentRunWidget.event.bugRootCauseProposedWithPatch": "Ursache mit Patch vorgeschlagen",
  "agentRunWidget.event.bugVerificationResult": "Bug-Verifizierung {status}",
  "agentRunWidget.event.bugInvestigationCompleted": "Bug-Untersuchung {status}",
  "agentRunWidget.event.bugInvestigationFailed": "Bug-Untersuchung fehlgeschlagen: {message}",
  "agentRunWidget.status.loading": "Lädt…",
  "agentRunWidget.summary.loading": "Lauf-Status wird geladen…",
  "agentRunWidget.summary.running": "{label} läuft.",
  "agentRunWidget.summary.dryRun": "{label} hat einen prüfbaren Dry-Run erzeugt.",
  "agentRunWidget.summary.fixProposed": "{label} hat einen Fix vorgeschlagen.",
  "agentRunWidget.summary.fixApplied": "{label} hat Änderungen übernommen.",
  "agentRunWidget.summary.investigationOnly": "{label} wurde ohne Patch abgeschlossen.",
  "agentRunWidget.summary.failed": "{label} ist fehlgeschlagen.",
  "agentRunWidget.summary.cancelled": "{label} wurde abgebrochen.",
  "agentRunWidget.summary.completed": "{label} abgeschlossen.",
  "agentRunWidget.summary.evidenceWithDiff": "{label}: Nachweis mit prüfbarem Diff geladen.",
  "agentRunWidget.summary.evidenceOutcome": "{label}: Nachweis geladen: {outcome}.",
  "agentRunWidget.summary.unknownOutcome": "unbekannt",
  "agentRunWidget.verification.title": "Verifizierung",
  "editorVerification.kind.test": "Tests",
  "editorVerification.kind.targetedTest": "Datei-Tests",
  "editorVerification.kind.typecheck": "Typprüfung",
  "editorVerification.kind.lint": "Lint",
  "editorVerification.kind.build": "Build",
  "editorVerification.starting": "Verifizierung: startet…",
  "editorVerification.step": "Verifizierung: {step}…",
  "editorVerification.blocked.waiting": "blockiert. Keiko wartet auf den Bericht.",
  "editorVerification.blocked.isolation":
    "Dieser Computer kann die Prüfung nicht isoliert ausführen.",
  "editorVerification.blocked.changed":
    "Die freigegebenen Skripte wurden geändert. Prüfe sie vor dem nächsten Versuch.",
  "editorVerification.blocked.binding":
    "Keiko konnte die freigegebenen Skripte nicht verifizieren.",
  "editorVerification.blocked.memory":
    "Keiko kann das Speicherlimit auf diesem Computer nicht durchsetzen.",
  "editorVerification.blocked.windows":
    "Die Ausführung in der Windows-Workbench ist nicht verfügbar oder nicht mehr erlaubt.",
  "editorVerification.blocked.plan":
    "Die Prüfung passt nicht zum Arbeitsbereich oder zu den unterstützten Schritten.",
  "editorVerification.blocked.missing":
    "Keiko hat die Prüfung blockiert. Im Bericht fehlt der Grund.",
  "editorVerification.blocked.unknown":
    "Keiko hat die Prüfung blockiert. Keiko konnte den Grund im Bericht nicht zuordnen.",
  "editorVerification.stepDone": "Verifizierung: {step} {status}",
  "editorVerification.waiting": "Verifizierung: wartet auf eine freie Verbindung",
  "editorVerification.cancelling": "Verifizierung: wird abgebrochen…",
  "editorVerification.cancelFailed": "Verifizierung: Abbrechen fehlgeschlagen",
  "editorVerification.statusUnknown": "Verifizierung: Stand unbekannt",
  "editorVerification.startFailed": "Verifizierung: Start fehlgeschlagen",
  "editorVerification.trustFailed": "Verifizierung: Vertrauensänderung nicht bestätigt",
  "editorVerification.trustRequired": "Verifizierung: erst den Arbeitsbereichsskripten vertrauen",
  "editorVerification.unavailable": "Verifizierung: {kind} nicht verfügbar",
  "verificationVerdict.status": "Verifizierung: {verdict}",
  "verificationVerdict.passed": "bestanden",
  "verificationVerdict.passedOneNotRun": "bestanden, 1 Prüfung lief nicht",
  "verificationVerdict.passedSomeNotRun": "bestanden, {count} Prüfungen liefen nicht",
  "verificationVerdict.failed": "fehlgeschlagen",
  "verificationVerdict.timedOut": "Zeitlimit erreicht",
  "verificationVerdict.resourceExceeded": "Ressourcenlimit überschritten",
  "verificationVerdict.cancelled": "abgebrochen",
  "verificationVerdict.denied": "nicht geprüft (nicht zugelassen)",
  "verificationVerdict.skipped": "nicht vollständig geprüft",
  "agentRunWidget.field.status": "Status",
  "agentRunWidget.field.duration": "Dauer",
  "agentRunWidget.field.confidence": "Konfidenz",
  "agentRunWidget.field.outcome": "Ergebnis",
  "agentRunWidget.field.changedFiles": "Geänderte Dateien",
  "agentRunWidget.field.patchSize": "Patch-Größe",
  "agentRunWidget.result.report": "Bericht",
  "agentRunWidget.result.failure": "Fehler",
  "agentRunWidget.result.coveredBehavior": "Abgedecktes Verhalten",
  "agentRunWidget.result.knownGaps": "Bekannte Lücken",
  "agentRunWidget.result.verificationNote": "Verifizierungshinweis",
  "agentRunWidget.result.nextActions": "Nächste Schritte",
  "agentRunWidget.result.dryRunPreview": "Dry-Run-Vorschau",
  "agentRunWidget.result.proposedDiff": "Vorgeschlagener Diff",
  "agentRunWidget.result.applied": "Übernommen",
  "agentRunWidget.hypothesis.title": "Hypothese",
  "agentRunWidget.hypothesis.rootCause": "Ursache",
  "agentRunWidget.hypothesis.regressionTest": "Regressionstest",
  "agentRunWidget.hypothesis.uncertainty": "Unsicherheit",
  "agentRunWidget.confidence.high": "Hoch",
  "agentRunWidget.confidence.medium": "Mittel",
  "agentRunWidget.confidence.low": "Niedrig — prüfen",
  "agentRunWidget.error.loadEvidence": "Nachweis konnte nicht geladen werden.",
  "agentRunWidget.error.loadReport": "Lauf-Bericht konnte nicht geladen werden.",
  "agentRunWidget.error.cancelRun": "Lauf konnte nicht abgebrochen werden.",
  "agentRunWidget.error.applyRun": "Lauf konnte nicht übernommen werden.",
  "agentRunWidget.empty.title": "Details zum Agentenlauf sind nicht verfügbar.",
  "agentRunWidget.costClassTitle": "Modell-Kostenklasse",
  "agentRunWidget.runIdLabel": "Lauf {id}",
  "agentRunWidget.meter.elapsed": "Laufzeit",
  "agentRunWidget.meter.usage": "Nutzung",
  "agentRunWidget.meter.noUsage": "Keine Modellnutzung",
  "agentRunWidget.meter.tokens": "{tokens} Token",
  "agentRunWidget.meter.latency": "Latenz",
  "agentRunWidget.perm.noWorkspace": "kein Arbeitsbereich",
  "agentRunWidget.log.ariaLabel": "Lauf-Ereignisse",
  "agentRunWidget.log.connecting": "Verbindung zu Lauf-Ereignissen wird hergestellt…",
  "agentRunWidget.log.waiting": "Warten auf Lauf-Ereignisse…",
  "agentRunWidget.evidence.title": "Nachweis",
  "agentRunWidget.apply.applying": "Wird übernommen…",
  "agentRunWidget.apply.confirmSingular": "Übernahme bestätigen ({count} Datei)",
  "agentRunWidget.apply.confirmPlural": "Übernahme bestätigen ({count} Dateien)",
  "agentRunWidget.apply.apply": "Übernehmen",
  "agentRunWidget.controls.cancel": "Abbrechen",
  "gitClientWindow.initialize.action": "Git-Repository anlegen",
  "gitClientWindow.initialize.title": "In diesem Ordner ein Git-Repository anlegen?",
  "gitClientWindow.initialize.body":
    "Keiko legt in diesem Ordner ein lokales Git-Repository mit dem Branch main an. Deine Dateien bleiben unverändert, und es wird nichts committet oder hochgeladen.",
  "gitClientWindow.initialize.busy": "Wird angelegt…",
  "gitClientWindow.initialize.failed": "Das Repository konnte nicht angelegt werden. {reason}",
  "gitClientWindow.confirm.branchSwitch.title": "Branchwechsel bestätigen",
  "gitClientWindow.confirm.branchSwitch.body":
    "Zu {branch} wechseln? Dateien im Arbeitsbaum können sich ändern. Offene Editor-Puffer werden nach erfolgreichem Git-Vorgang abgeglichen.",
  "gitClientWindow.confirm.branchSwitch.action": "Branch wechseln",
  "gitClientWindow.confirm.pull.title": "Pull bestätigen",
  "gitClientWindow.confirm.pull.body":
    "Änderungen von {upstream} in {branch} übernehmen? Offene Editor-Puffer werden nach erfolgreichem Git-Vorgang abgeglichen.",
  "gitClientWindow.confirm.pull.action": "Änderungen übernehmen",
  "gitClientWindow.confirm.cancel": "Abbrechen",
  "gitClientWindow.confirm.push.titleOne": "1 Commit pushen?",
  "gitClientWindow.confirm.push.title": "{count} Commits pushen?",
  "gitClientWindow.confirm.push.titleUnknown": "Diesen Branch pushen?",
  "gitClientWindow.confirm.push.body": "Auf dem Server können andere diese Arbeit sehen.",
  "gitClientWindow.confirm.push.unknown":
    "Keiko kann nicht erkennen, welche Commits der Server schon hat, und zählt die neuen deshalb nicht.",
  "gitClientWindow.confirm.push.repository": "Repository",
  "gitClientWindow.confirm.push.server": "Server",
  "gitClientWindow.confirm.push.address": "Adresse",
  "gitClientWindow.confirm.push.branch": "Branch",
  "gitClientWindow.confirm.push.branchNew": "{branch} (neu auf dem Server)",
  "gitClientWindow.confirm.push.branchOther": "{branch}, auf dem Server {target}",
  "gitClientWindow.confirm.push.branchOtherNew": "{branch}, auf dem Server {target} (dort neu)",
  "gitClientWindow.confirm.push.showOne": "Den Commit anzeigen",
  "gitClientWindow.confirm.push.show": "Die {count} Commits anzeigen",
  "gitClientWindow.confirm.push.moreOne": "und 1 weiterer",
  "gitClientWindow.confirm.push.more": "und {count} weitere",
  "gitClientWindow.confirm.push.uncommittedOne":
    "1 nicht committete Änderung bleibt auf diesem Computer.",
  "gitClientWindow.confirm.push.uncommitted":
    "{count} nicht committete Änderungen bleiben auf diesem Computer.",
  "gitClientWindow.confirm.push.localSteps":
    "Hier ist eine Pre-Push-Prüfung oder Git LFS eingerichtet. Keikos Push führt beides nicht aus, Dateien in Git LFS werden also nicht hochgeladen.",
  "gitClientWindow.confirm.push.action": "Pushen",
  "gitClientWindow.confirm.headCommit": "Letzter Commit",
  "gitClientWindow.confirm.pr.title": "Diesen Pull Request erstellen?",
  "gitClientWindow.confirm.pr.body": "Andere können ihn auf dem Server sehen und prüfen.",
  "gitClientWindow.confirm.pr.name": "Titel",
  "gitClientWindow.confirm.pr.from": "Von",
  "gitClientWindow.confirm.pr.into": "Nach",
  "gitClientWindow.confirm.pr.action": "Pull Request erstellen",
  "gitClientWindow.send.pr-exists.title": "Für {branch} gibt es schon einen Pull Request",
  "gitClientWindow.send.pr-exists.body":
    "Öffne ihn auf dem Server, um ihn zu lesen oder zu ändern.",
  "gitClientWindow.send.pr-refused.title": "Der Server hat diesen Pull Request abgelehnt",
  "gitClientWindow.send.pr-refused.body":
    "Es wurde kein Pull Request erstellt. Prüfe deinen Zugriff, den Titel und die Branches und versuche es dann erneut.",
  "gitClientWindow.send.keiko-busy.title": "Keiko ist noch mit anderen Git-Aufgaben beschäftigt",
  "gitClientWindow.send.keiko-busy.body": "Es wurde nichts gesendet. Versuche es gleich erneut.",
  "gitClientWindow.send.server-busy.title": "Der Server nimmt gerade keine Anfragen mehr an",
  "gitClientWindow.send.server-busy.body":
    "Es wurde kein Pull Request erstellt. Warte ein paar Minuten und versuche es dann erneut.",
  "gitClientWindow.send.fetch-elsewhere.title":
    "Dieses Remote ruft aus einem anderen Repository ab",
  "gitClientWindow.send.fetch-elsewhere.body":
    "Es wurde nichts gesendet. Für GitHub braucht Keiko dasselbe Repository zum Abrufen und zum Pushen. Setze beide Adressen dieses Remotes auf das Repository, in das du pushst, und prüfe dann erneut.",
  "gitClientWindow.send.branch-name.title": "Keiko kann einen Branch mit diesem Namen nicht pushen",
  "gitClientWindow.send.branch-name.body":
    "Es wurde nichts gesendet. Erstelle einen Branch mit einem einfacheren Namen und pushe diesen.",
  "gitClientWindow.send.push-refused.title": "Der Server hat diesen Push abgelehnt",
  "gitClientWindow.send.push-refused.body":
    "Eine Regel auf dem Server hat ihn gestoppt, und er hat keinen deiner Commits übernommen. Ist der Branch geschützt, lege sie auf einen eigenen Branch. Sonst frage, wer den Server betreut, welche Regel es war.",
  "gitClientWindow.send.not-allowed-pr.title":
    "Die Regeln hier lassen diesen Pull Request nicht zu",
  "gitClientWindow.send.not-allowed-pr.body":
    "Es wurde kein Pull Request erstellt. Wähle einen anderen Ziel-Branch.",
  "gitClientWindow.send.not-created.title": "Der Pull Request wurde nicht erstellt",
  "gitClientWindow.send.not-created.body":
    "Deine Angaben sind noch da. Sieh dir die technischen Details an und versuche es dann erneut.",
  "gitClientWindow.send.not-updated.title": "Der Pull Request wurde nicht aktualisiert",
  "gitClientWindow.send.not-updated.body":
    "Deine Angaben sind noch da. Sieh dir die technischen Details an und versuche es dann erneut.",
  "gitClientWindow.send.unconfirmed.title": "Die Änderung ließ sich nicht bestätigen",
  "gitClientWindow.send.unconfirmed.body":
    "Der Pull Request kann schon geändert sein. Sieh auf dem Server nach und erstelle dann eine neue Vorschau.",
  "gitClientWindow.send.branch-differs.title":
    "{branch} auf dem Server stimmt nicht mit deinem Branch hier überein",
  "gitClientWindow.send.branch-differs.body":
    "Es wurde kein Pull Request erstellt. Rufe den aktuellen Stand ab, dann zeigt das Git-Fenster den nächsten Schritt.",
  "gitClientWindow.send.branch-differs-update.title":
    "{branch} auf dem Server stimmt nicht mit deinem Branch hier überein",
  "gitClientWindow.send.branch-differs-update.body":
    "Der Pull Request wurde nicht geändert. Rufe den aktuellen Stand ab, dann zeigt das Git-Fenster den nächsten Schritt.",
  "gitClientWindow.send.server-busy-update.title": "Der Server nimmt gerade keine Anfragen mehr an",
  "gitClientWindow.send.server-busy-update.body":
    "Der Pull Request wurde nicht geändert. Warte ein paar Minuten und versuche es dann erneut.",
  "gitClientWindow.confirm.push.asOf": "Gezählt nach dem Stand des letzten Abrufens.",
  "gitClientWindow.send.no-answer-update.title": "Die Antwort des Servers fehlt",
  "gitClientWindow.send.no-answer-update.body":
    "Der Pull Request ist vielleicht schon aktualisiert. Sieh auf dem Server nach, bevor du ihn erneut aktualisierst.",
  "gitClientWindow.send.no-preview.title": "Die Vorschau konnte nicht geladen werden",
  "gitClientWindow.send.no-preview.body":
    "Deine Angaben sind noch da. Sieh dir die technischen Details an und versuche es dann erneut.",
  "gitClientWindow.send.repository-unread.title": "Keiko konnte das Repository nicht lesen",
  "gitClientWindow.send.repository-unread.body":
    "Es wurde nichts gesendet. Versuche es erneut. Bleibt es dabei, prüfe das Repository mit Git.",
  "gitClientWindow.send.updated.title": "Pull Request #{number} aktualisiert",
  "gitClientWindow.send.updated.body": "Deine Änderungen sind auf dem Server.",
  "gitClientWindow.confirm.push.upToDate":
    "Die Prüfung hat keine neuen Commits zum Senden gefunden.",
  "gitClientWindow.send.created.title": "Pull Request #{number} erstellt",
  "gitClientWindow.send.created.body": "Andere können ihn auf dem Server prüfen.",
  "gitClientWindow.send.step.checkAgain": "Erneut prüfen",
  "gitClientWindow.send.step.tryAgain": "Erneut versuchen",
  "gitClientWindow.send.step.createBranch": "Branch erstellen",
  "gitClientWindow.send.step.fetch": "Abrufen",
  "gitClientWindow.send.step.openPods": "Knowledge Pods öffnen",
  "gitClientWindow.send.step.push": "Pushen",
  "gitClientWindow.send.confirmation-required.title": "Deine Bestätigung ist abgelaufen",
  "gitClientWindow.send.confirmation-required.body":
    "Es wurde nichts gesendet. Prüfe die Angaben und bestätige erneut.",
  "gitClientWindow.send.default-branch.title": "{branch} ist der Standard-Branch",
  "gitClientWindow.send.default-branch.body":
    "Es wurde nichts gesendet. Lege deine Commits auf einen eigenen Branch und pushe diesen.",
  "gitClientWindow.send.not-allowed.title": "Die Regeln hier lassen diesen Push nicht zu",
  "gitClientWindow.send.not-allowed.body":
    "Es wurde nichts gesendet. Lege deine Commits auf einen eigenen Branch und pushe diesen.",
  "gitClientWindow.send.task-workspace.title": "Dieser Ordner gehört zu einer Workbench-Aufgabe",
  "gitClientWindow.send.task-workspace.body":
    "Es wurde nichts gesendet. Sende aus der Aufgabe in der Workbench.",
  "gitClientWindow.send.nothing-to-send.title": "Der Server hat schon alle deine Commits",
  "gitClientWindow.send.nothing-to-send.body": "Es gibt nichts zu pushen.",
  "gitClientWindow.send.no-branch.title": "Kein Branch mit Commits ist ausgecheckt",
  "gitClientWindow.send.no-branch.body": "Wechsle zu einem Branch mit Commits oder erstelle einen.",
  "gitClientWindow.send.no-remote.title": "Dieses Repository hat noch keinen Server",
  "gitClientWindow.send.no-remote.body":
    "Füge ein Git-Remote mit dem Namen origin hinzu und versuche es dann erneut.",
  "gitClientWindow.send.several-addresses.title": "Dieses Remote hat mehrere Push-Adressen",
  "gitClientWindow.send.several-addresses.body":
    "Es wurde nichts gesendet. Keiko pusht an eine Adresse. Lass in den Git-Einstellungen nur eine stehen und prüfe dann erneut.",
  "gitClientWindow.send.address-unclear.title": "Keiko erkennt nicht, wohin das ginge",
  "gitClientWindow.send.address-unclear.body":
    "Es wurde nichts gesendet. Berichtige die Adresse des Remotes in den Git-Einstellungen und prüfe dann erneut.",
  "gitClientWindow.send.github-not-in-pod.title": "Dieses Repository ist in keinem GitHub-Pod",
  "gitClientWindow.send.github-not-in-pod.body":
    "Nimm es in den Knowledge Pods in einen Pod auf und versuche es dann erneut.",
  "gitClientWindow.send.not-github.title": "Dieser Server ist kein verbundenes GitHub",
  "gitClientWindow.send.not-github.body":
    "Keiko erstellt Pull Requests auf GitHub-Servern, die in den Knowledge Pods verbunden sind. Verbinde diesen dort oder erstelle den Pull Request auf der Webseite des Servers.",
  "gitClientWindow.send.github-unavailable.title": "Keiko konnte die GitHub-Verbindung nicht lesen",
  "gitClientWindow.send.github-unavailable.body":
    "Es wurde nichts gesendet. Deine Commits sind auf diesem Computer sicher.",
  "gitClientWindow.send.branch-unreadable.title": "Keiko konnte den Branch nicht prüfen",
  "gitClientWindow.send.branch-unreadable.body":
    "Es wurde kein Pull Request erstellt. Prüfe den Repository-Zugriff in den Knowledge Pods und versuche es erneut.",
  "gitClientWindow.send.branch-unreadable-update.title": "Keiko konnte den Branch nicht prüfen",
  "gitClientWindow.send.branch-unreadable-update.body":
    "Der Pull Request wurde nicht geändert. Prüfe den Repository-Zugriff in den Knowledge Pods und versuche es erneut.",
  "gitClientWindow.send.created-unconfirmed.title":
    "Pull Request Nr. {number} konnte nicht geprüft werden",
  "gitClientWindow.send.created-unconfirmed.body":
    "Öffne ihn auf dem Server und prüfe seine Commits, bevor du fortfährst.",
  "gitClientWindow.send.send-unavailable.title": "Keiko konnte den Pull Request nicht senden",
  "gitClientWindow.send.send-unavailable.body": "Die Anfrage ist auf diesem Computer geblieben.",
  "gitClientWindow.sync.upstreamGone":
    "{ref} ist nicht mehr auf dem Server. Du kannst diesen Branch erneut pushen.",
  "gitClientWindow.send.branch-not-sent.title":
    "{branch} ist noch nicht vollständig auf dem Server",
  "gitClientWindow.send.branch-not-sent.body":
    "Es wurde kein Pull Request erstellt. Pushe den Branch zuerst und erstelle dann den Pull Request.",
  "gitClientWindow.send.base-not-allowed.title": "Der Pull Request kann nicht nach {branch} gehen",
  "gitClientWindow.send.base-not-allowed.body":
    "Es wurde kein Pull Request erstellt. Wähle einen anderen Ziel-Branch.",
  "gitClientWindow.send.switched-off-pr.title":
    "Pull Requests aus Keiko zu erstellen ist hier abgeschaltet",
  "gitClientWindow.send.switched-off-pr.body": "Deine Administration kann das ändern.",
  "gitClientWindow.send.no-answer.title": "Die Antwort des Servers fehlt",
  "gitClientWindow.send.no-answer.body":
    "Deine Commits sind vielleicht schon dort. Rufe den Stand ab, bevor du erneut pushst.",
  "gitClientWindow.send.no-answer-pr.title": "Die Antwort des Servers fehlt",
  "gitClientWindow.send.no-answer-pr.body":
    "Den Pull Request gibt es vielleicht schon. Sieh auf dem Server nach, bevor du ihn erneut erstellst.",
  "gitClientWindow.send.protected-branch.title": "{branch} ist geschützt",
  "gitClientWindow.send.protected-branch.body":
    "Es wurde nichts gesendet. Lege deine Commits auf einen eigenen Branch und pushe diesen.",
  "gitClientWindow.send.changed.title": "Seit deiner Prüfung hat sich etwas geändert",
  "gitClientWindow.send.changed.body":
    "Es wurde nichts gesendet. Prüfe die neuen Angaben und bestätige dann erneut.",
  "gitClientWindow.send.server-ahead.title": "Auf dem Server liegen neuere Commits",
  "gitClientWindow.send.server-ahead.body":
    "Es wurde nichts gesendet. Rufe sie ab, führe sie mit deinem Branch zusammen und pushe dann erneut.",
  "gitClientWindow.send.github-not-connected.title":
    "Dieses Repository hat keine GitHub-Verbindung",
  "gitClientWindow.send.github-not-connected.body":
    "Verbinde den Server in den Knowledge Pods und nimm das Repository in einen Pod auf.",
  "gitClientWindow.send.checkout-busy.title": "Dieser Ordner wird gerade benutzt",
  "gitClientWindow.send.checkout-busy.body":
    "Es wurde nichts gesendet. Eine Workbench-Aufgabe oder ein anderer Git-Schritt benutzt ihn, oder Änderungen einer beendeten Aufgabe werden gerade zurückgenommen oder wiederhergestellt. Versuche es erneut, wenn das erledigt ist.",
  "gitClientWindow.send.switched-off.title": "Pushen aus Keiko ist hier abgeschaltet",
  "gitClientWindow.send.switched-off.body":
    "Deine Administration kann das ändern. Deine Commits bleiben auf diesem Computer.",
  "gitClientWindow.send.transport-unusable.title":
    "Keiko konnte die Proxy- oder Zertifikatseinstellungen nicht verwenden",
  "gitClientWindow.send.transport-unusable.body":
    "Es wurde nichts gesendet. Prüfe die Proxy- und Zertifikatseinstellungen von Git und von Keiko und versuche es erneut.",
  "gitClientWindow.send.sign-in-waiting.title": "Git hat noch auf deine Anmeldung gewartet",
  "gitClientWindow.send.sign-in-waiting.body":
    "Keiko hat den Push beendet. Deine Commits sind auf diesem Computer sicher. Bestätige ein offenes Systemfenster oder verbinde bei einem GitHub-Server diesen in Keiko und versuche es erneut.",
  "gitClientWindow.send.server-unreachable.title": "Der Server ist nicht erreichbar",
  "gitClientWindow.send.server-unreachable.body":
    "Deine Commits sind auf diesem Computer sicher. Prüfe das Netzwerk und versuche es dann erneut.",
  "gitClientWindow.branch.createdPendingSwitch":
    "Der Branch {branch} wurde erstellt, aber der Wechsel dorthin ist fehlgeschlagen. Behebe das Problem und wechsle anschließend über die Branch-Liste dorthin.",
  "gitClientWindow.addRepository.title": "Repository hinzufügen",
  "gitClientWindow.addRepository.close": "Schließen",
  "gitClientWindow.addRepository.mode": "Hinzufügemodus",
  "gitClientWindow.addRepository.clone": "Repository klonen",
  "gitClientWindow.addRepository.open": "Repository öffnen",
  "gitClientWindow.addRepository.openLocal": "Lokales Repository öffnen",
  "gitClientWindow.addRepository.repositoryUrl": "Repository-URL",
  "gitClientWindow.addRepository.cloneDestination": "In Ordner klonen",
  "gitClientWindow.addRepository.localPath": "Lokaler Repository-Pfad",
  "gitClientWindow.addRepository.chooseLocal": "Lokales Repository auswählen",
  "gitClientWindow.addRepository.pickerBusy": "Eine andere Ordnerauswahl ist bereits geöffnet.",
  "gitClientWindow.addRepository.pickerUnsupported":
    "Die Ordnerauswahl ist in dieser Keiko-Sitzung nicht verfügbar.",
  "gitClientWindow.addRepository.cancel": "Abbrechen",
  "gitClientWindow.addRepository.adding": "Wird hinzugefügt…",
  "gitClientWindow.addRepository.refusal.repository-url-invalid":
    "Eine HTTPS- oder SSH-Adresse eingeben, etwa https://host/org/repo.git oder git@host:org/repo.git, ohne Passwort darin.",
  "gitClientWindow.addRepository.refusal.repository-host-unverified":
    "Keiko konnte den Server dieses Repositorys nicht prüfen: Er wurde nicht gefunden, oder Keiko klont nicht von Adressen dieser Art. Die Adresse prüfen.",
  "gitClientWindow.addRepository.refusal.repository-host-key-untrusted":
    "Dieser Computer vertraut dem SSH-Schlüssel des Servers noch nicht. Einmal per ssh verbinden, um den Schlüssel zu bestätigen.",
  "gitClientWindow.addRepository.refusal.repository-clone-failed":
    "Git konnte dieses Repository nicht klonen. Adresse und Ziel prüfen.",
  "gitClientWindow.addRepository.refusal.git-unavailable":
    "Git ist auf diesem Computer nicht verfügbar.",
  "gitClientWindow.addRepository.refusal.repository-access-refused":
    "Das Repository wurde nicht gefunden, oder es besteht kein Zugriff darauf.",
  "gitClientWindow.addRepository.refusal.repository-unreachable":
    "Der Server des Repositorys war nicht erreichbar. Später noch einmal versuchen.",
  "gitClientWindow.addRepository.refusal.destination-exists":
    "Dort gibt es schon einen Ordner mit diesem Namen. Ein anderes Ziel wählen.",
  "gitClientWindow.addRepository.refusal.destination-holds-clone":
    "Dieser Ordner enthält dieses Repository bereits. Füge ihn über „Lokales Repository öffnen“ hinzu, statt es erneut zu klonen.",
  "gitClientWindow.addRepository.refusal.destination-invalid":
    "Einen vollständigen Pfad in einem vorhandenen Ordner angeben.",
  "gitClientWindow.addRepository.refusal.destination-denied":
    "Keiko darf dort keinen Ordner anlegen. Ein anderes Ziel wählen.",
  "gitClientWindow.addRepository.refusal.folder-not-found": "Diesen Ordner gibt es nicht.",
  "gitClientWindow.addRepository.refusal.folder-not-a-directory":
    "Dieser Pfad ist eine Datei, kein Ordner.",
  "gitClientWindow.addRepository.refusal.folder-invalid":
    "Den vollständigen Pfad eines Ordners angeben.",
  "gitClientWindow.addRepository.refusal.folder-denied":
    "Keiko darf diesen Ordner nicht verwenden.",
  "gitClientWindow.addRepository.code.authFailed":
    "Der Server hat die Anmeldung für dieses Repository nicht angenommen. Die GitHub-Verbindung in den Knowledge Pods oder die Anmeldung bei diesem Server prüfen.",
  "gitClientWindow.addRepository.code.timeout":
    "Git hat 10 Minuten lang keinen Fortschritt gemeldet, deshalb hat Keiko das Klonen beendet. Die Netzwerkverbindung prüfen und noch einmal versuchen.",
  "gitClientWindow.addRepository.code.needsPod":
    "Keiko konnte dieses Repository nicht öffnen. Ist es privat, bitte GitHub verbinden und das Repository zu einem GitHub-Pod in den Knowledge Pods hinzufügen: Keiko nutzt die Git-Anmeldung dieses Computers nicht für GitHub.",
  "gitClientWindow.addRepository.code.connectionUnavailable":
    "Keiko konnte die GitHub-Verbindung für dieses Repository nicht nutzen. Die Verbindung in den Knowledge Pods prüfen und noch einmal versuchen.",
  "gitClientWindow.addRepository.code.registrationFailed":
    "Das Repository wurde geklont und bleibt in seinem Ordner, aber Keiko konnte es nicht hinzufügen. Füge den Ordner über „Lokales Repository öffnen“ hinzu.",
  "gitClientWindow.addRepository.code.publishFailed":
    "Das Repository wurde geklont, aber Keiko konnte es nicht in den gewählten Ordner verschieben, weil der Ordner in Benutzung ist. Der fertige Klon wurde hier behalten: {location}. Beende, was ihn benutzt, oder verschiebe den Ordner selbst und füge ihn dann über „Lokales Repository öffnen“ hinzu.",
  "gitClientWindow.addRepository.code.publishFailedOther":
    "Das Repository wurde geklont, aber Keiko konnte es nicht in den gewählten Ordner verschieben. Der fertige Klon wurde hier behalten: {location}. Verschiebe den Ordner selbst und füge ihn dann über „Lokales Repository öffnen“ hinzu.",
  "gitClientWindow.addRepository.code.publishFailedElsewhere":
    "Das Repository wurde geklont, aber Keiko konnte es nicht in den gewählten Ordner verschieben. Der fertige Klon wurde neben dem gewählten Ordner behalten, in einem Ordner, dessen Name mit .keiko-clone- beginnt. Verschiebe ihn selbst und füge ihn dann über „Lokales Repository öffnen“ hinzu.",
  "gitClientWindow.addRepository.code.certificateNotTrusted":
    "Dieser Computer vertraut dem Sicherheitszertifikat des Servers nicht. Prüft die Firma den Netzwerkverkehr, muss ihrem Zertifikat vertraut werden: bei einem Repository über einen GitHub-Pod in den vertrauten Zertifikaten von Keiko (CA-Bundle), bei jedem anderen auf diesem Computer (im Zertifikatsspeicher des Systems oder in den Einstellungen von Git). Bei der Administration nachfragen und noch einmal versuchen.",
  "gitClientWindow.addRepository.code.podAmbiguous":
    "Zwei GitHub-Pods enthalten dieses Repository, deshalb kann Keiko nicht wählen, welche Verbindung gilt. Das Repository in den Knowledge Pods nur einem Pod zuordnen und noch einmal versuchen.",
  "gitClientWindow.addRepository.redirected":
    "Deine Git-Einstellungen leiten diese Adresse um. Keiko verbindet sich mit {address}.",
  "gitClientWindow.addRepository.notice.filtersSkipped":
    "Das Repository wurde geklont. Deine Git-Filter (zum Beispiel Git LFS) wurden bei diesem Klonen nicht ausgeführt, große Dateien können daher noch Platzhalterdateien sein. Hole sie im Ordner mit git lfs pull.",
  "gitClientWindow.addRepository.done": "Fertig",
  "gitClientWindow.addRepository.progress.starting": "Verbindung zum Repository wird aufgebaut…",
  "gitClientWindow.addRepository.progress.preparing":
    "Der Server bereitet die Dateien vor… {percent} %",
  "gitClientWindow.addRepository.progress.receiving": "Die Dateien werden geladen… {percent} %",
  "gitClientWindow.addRepository.progress.resolving":
    "Der Verlauf wird zusammengesetzt… {percent} %",
  "gitClientWindow.addRepository.progress.checkout":
    "Die Dateien werden im Ordner angelegt… {percent} %",
  "gitClientWindow.addRepository.progress.phase.preparing": "Der Server bereitet die Dateien vor…",
  "gitClientWindow.addRepository.progress.phase.receiving": "Die Dateien werden geladen…",
  "gitClientWindow.addRepository.progress.phase.resolving": "Der Verlauf wird zusammengesetzt…",
  "gitClientWindow.addRepository.progress.phase.checkout": "Die Dateien werden im Ordner angelegt…",
  "gitClientWindow.addRepository.code.unsafeRepository":
    "Git hat sich geweigert, im Zielordner zu arbeiten, weil er einem anderen Benutzer gehört. Ein anderes Ziel wählen.",
  "gitClientWindow.addRepository.code.cancelled":
    "Das Klonen wurde abgebrochen, bevor es fertig war.",
  "gitClientWindow.addRepository.code.badRequest":
    "Keiko konnte diese Anfrage nicht lesen. Adresse und Ordner prüfen und noch einmal versuchen.",
  "gitClientWindow.addRepository.code.tooLarge":
    "Die Anfrage war zu groß. Eine kürzere Adresse oder einen kürzeren Ordnerpfad verwenden.",
  "gitClientWindow.addRepository.code.alreadyAdded": "Dieses Repository wurde bereits hinzugefügt.",
  "gitClientWindow.addRepository.code.identityChanged":
    "Der Ordner an diesem Pfad ist nicht mehr das Repository, das Keiko zuvor hinzugefügt hat. Den Pfad prüfen.",
  "gitClientWindow.addRepository.code.locationUnreadable":
    "Dieser Ordner ist vielleicht schon von einem früheren Ort aus hinzugefügt, den Keiko gerade nicht lesen kann. Stelle den Zugriff auf diesen Ort wieder her oder entferne seinen Eintrag mit „Repository entfernen…“ in der Coding Workbench und füge den Ordner dann erneut hinzu.",
  "gitClientWindow.addRepository.code.generic":
    "Keiko konnte dieses Repository nicht hinzufügen. Noch einmal versuchen.",
  "gitClientWindow.addRepository.pickerFailed":
    "Die Ordnerauswahl konnte nicht geöffnet werden. Stattdessen den Ordnerpfad eingeben.",
  "gitClientWindow.repository.reconnectFailed":
    "Die Repository-Verbindung ist fehlgeschlagen: {detail}",
  "gitClientWindow.repository.workspaceUnavailable":
    "Dieses Repository ist derzeit mit keinem Workspace verbunden. Verbinde es erneut, um fortzufahren.",
  "gitClientWindow.repository.unavailable":
    "Dieses lokale Repository ist nicht verfügbar. Wähle ein anderes Repository aus.",
  "gitClientWindow.history.commitUnavailable":
    "Der angeforderte Commit ist im begrenzten Verlauf nicht verfügbar.",
  "gitClientWindow.diff.unavailable": "Dieser Diff ist nicht verfügbar",
  "gitClientWindow.diff.unavailableLine": "Dieses Repository kann gerade nicht gelesen werden.",
  "gitClientWindow.history.loadFailed": "Der Commit-Verlauf konnte nicht geladen werden.",
  "gitClientWindow.status.loadFailed": "Der Repository-Status konnte nicht geladen werden.",
  "gitClientWindow.read.retryNamed": "Erneut versuchen: {read}",
  "gitClientWindow.remotes.read": "Git-Remotes laden",
  "gitClientWindow.remotes.loadFailed": "Die Git-Remotes konnten nicht geladen werden.",
  "gitClientWindow.branch.loadFailed": "Die Branches konnten nicht geladen werden.",
  "gitClientWindow.sync.summaryUnavailable": "Der Sync-Status konnte nicht gelesen werden.",
  "gitClientWindow.history.loadMoreFailed": "Weitere Commits konnten nicht geladen werden.",
  "gitClientWindow.history.truncated":
    "Es werden die neuesten {count} Commits angezeigt; der Verlauf ist gekürzt.",
  "gitClientWindow.history.loadMore": "Weitere Commits laden",
  "gitClientWindow.history.loadingMore": "Weitere Commits werden geladen…",
  "gitClientWindow.history.retryLoadMore": "Commits erneut laden",
  "gitClientWindow.history.end": "Ende des Verlaufs. Geladene Commits: {count}.",
  "gitClientWindow.history.limitReached":
    "Die Grenze des begrenzten Verlaufs wurde erreicht. Ältere Commits sind hier nicht verfügbar.",
  "gitClientWindow.history.paginationStatusAria": "Status der Verlaufsseiten",
  "gitClientWindow.history.commitDetailsAria": "Commit-Details",
  "gitClientWindow.panel.pullRequestOpened": "Pull-Request-Panel geöffnet.",
  "gitClientWindow.panel.mergeOpened": "Merge-Panel geöffnet.",
  "gitClientWindow.panel.diffOpened": "Änderungsansicht geöffnet.",
  "gitClientWindow.sync.editorReconciliationFailed":
    "Der Pull wurde abgeschlossen, aber Editor-Puffer müssen wiederhergestellt werden. Prüfe offene Dateien, bevor du fortfährst.",
  "chat.turn.answerInterrupted": "Antwort unterbrochen",
  "chat.turn.failed": "Beitrag fehlgeschlagen",
  "chat.turn.cancelled": "Beitrag abgebrochen",
  "chat.turn.retryInComposer": "Im Eingabefeld erneut versuchen",
  "chat.answerCut.length.title": "Antwort am Längenlimit abgeschnitten",
  "chat.answerCut.length.body":
    "Das Modell hat seine maximale Länge erreicht. Der Text bleibt erhalten, ist aber nicht vollständig.",
  "chat.answerCut.continue": "Antwort fortsetzen",
  "chat.answerCut.continuePrompt":
    "Setze deine Antwort genau dort fort, wo sie aufgehört hat, in derselben Sprache.",
  "chat.claimNotice.label": "Hinweis von Keiko",
  "chat.claimNotice.noJiraCreate": "In diesem Durchgang wurde kein Jira-Vorgang angelegt.",
  "chat.claimNotice.noJiraApproval":
    "In diesem Durchgang wartet keine Jira-Freigabe. Das Lesen von Feldern oder Speichern eines Entwurfs erzeugt keine Freigabekarte.",
  "chat.claimNotice.jiraReportNotGenerated":
    "In diesem Durchgang wurde kein Jira-Bericht zum Herunterladen erzeugt. Codeblöcke lassen sich kopieren, sind aber keine Berichtsexporte.",
  "chat.claimNotice.toolCallNotExecuted":
    "Ein als Text geschriebener Tool-Aufruf in dieser Antwort wurde nicht ausgeführt.",
  "chat.contextElision.note.one":
    "Damit diese Unterhaltung ins Kontextfenster des Modells passt, hat Keiko dem Modell ein älteres Tool-Ergebnis nur noch als Kurzfassung geschickt. Vollständig steht es weiterhin beim Tool-Aufruf.",
  "chat.contextElision.note.other":
    "Damit diese Unterhaltung ins Kontextfenster des Modells passt, hat Keiko dem Modell {count} ältere Tool-Ergebnisse nur noch als Kurzfassung geschickt. Vollständig stehen sie weiterhin bei den Tool-Aufrufen.",
  "chat.turnEnd.lead": "Diese Anfrage wurde nicht abgeschlossen.",
  "chat.turnEnd.reason.budgetExhausted":
    "In diesem Durchgang wurde das Limit für Aktionen erreicht.",
  "chat.turnEnd.reason.deadline": "Die Zeit für diesen Durchgang ist abgelaufen.",
  "chat.turnEnd.reason.authorityInvalid":
    "Der Modus, die Quellen oder die Verbindung des Chats haben sich geändert.",
  "chat.turnEnd.reason.authenticationFailed":
    "Die Anmeldung bei Jira ist fehlgeschlagen. Das Zugangs-Token ist möglicherweise abgelaufen oder wurde widerrufen. Öffne das Fenster Knowledge Pods, ersetze das Token am Jira Pod und verifiziere die Verbindung.",
  "chat.turnEnd.reason.toolFailure": "Eine Aktion konnte nicht abgeschlossen werden.",
  "chat.turnEnd.reason.outputExhausted": "Das Modell hat sein Ausgabelimit erreicht.",
  "chat.turnEnd.reason.contextOverflow":
    "Die Unterhaltung passt nicht mehr in das Kontextfenster des Modells.",
  "chat.turnEnd.reason.toolNotOffered":
    "Das Modell hat eine Aktion angefordert, die in diesem Chat nicht verfügbar ist. Frag noch einmal oder nenne die gewünschte Aktion.",
  "chat.turnEnd.reason.modelFailure": "Die Anfrage an das Modell ist fehlgeschlagen.",
  "chat.turnEnd.completed": "In diesem Durchgang erledigt:",
  "chat.turnEnd.unconfirmed":
    "Gesendet, aber nicht bestätigt — prüfe das, bevor du es erneut versuchst:",
  "chat.turnEnd.unsettled":
    "Gestartet, aber nicht abgeschlossen — prüfe das, bevor du es erneut versuchst:",
  "chat.turnEnd.notDone":
    "Nicht erledigt — von Jira abgelehnt, durch einen früheren Eintrag blockiert oder nicht rechtzeitig gestartet:",
  "chat.turnEnd.itemWithoutKey": "(Eintrag {item}, ohne Schlüssel)",
  "chat.turnEnd.state.created": "angelegt",
  "chat.turnEnd.state.existing": "vorhanden",
  "chat.turnEnd.state.failed": "fehlgeschlagen",
  "chat.turnEnd.state.uncertain": "unsicher",
  "chat.turnEnd.state.skipped": "übersprungen",
  "chat.turnEnd.state.excluded": "ausgeschlossen",
  "chat.turnEnd.state.pending": "ausstehend",
  "chat.turnEnd.more": "…und {count} weitere.",
  "chat.turnEnd.counts":
    "Lesezugriffe abgeschlossen: {reads}. Abgelehnte oder fehlgeschlagene Aktionen: {refused}.",
  "chat.turnEnd.footer":
    "Der Rest der Anfrage wurde nicht erledigt. Schick eine weitere Nachricht, um hier weiterzumachen; abgeschlossene Schreibvorgänge werden nicht wiederholt, außer du verlangst sie erneut.",
  "chat.contextWindow.label": "Hinweis zum Kontextfenster",
  "chat.contextWindow.notice":
    "Der sichtbare Verlauf enthält {count} Beiträge. Kontext jenseits der Grenze von 48 Beiträgen kann komprimiert werden.",
  "grounded.files.capabilityUnattached":
    "Dieses Modell liefert selbst keine verlässlichen Quellenangaben. Dieser Antwort wurden keine Quellenangaben angehängt.",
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
  "grounded.uncertainty.memoryKind": "Gedächtniskontext",
  "grounded.uncertainty.warningReference": "Siehe den Zitierhinweis oben.",
  "grounded.uncertainty.memoryContext": "Die Antwort nutzte Gedächtniskontext ohne Quellenangabe.",
  "grounded.coverage.file":
    "Diese Antwort bezieht sich auf die verbundene Datei. Sie konnte nicht vollständig durchsucht werden (erfasste Ausschlüsse: {detail}).",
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
  "grounded.reference.cited": "Zitierter Beleg",
  "grounded.reference.readUncited": "Gelesen, nicht zitiert",
  "grounded.reference.unknown": "Lesestatus unbekannt",
  "grounded.reference.unread": "Nicht gelesen",
  "voiceDialog.interrupt.action": "Unterbrechen",
  "voiceDialog.interrupt.ariaLabel": "Assistenten unterbrechen",
  "voiceDialog.interrupt.unavailableHint": "Nur verfügbar, während der Assistent spricht",
  "chat.grounding.sourceUpdatePending": "Dein Entwurf bleibt erhalten.",
  "chat.grounding.sourceUpdateFailed":
    "Verbinde die Quelle vor dem Senden erneut. Dein Entwurf bleibt erhalten.",
  "chat.grounding.help":
    "Keiko sucht für quellenbezogene Antworten in den verbundenen Quellen und kennzeichnet allgemeines Wissen als eigene Einschätzung. Das Modell hat keine Datei-Werkzeuge. Öffne eine Datei in Dateien oder erwähne sie mit @, um sie in den Bereich aufzunehmen.",
  "scope.missing.add": "Datei in den Bereich aufnehmen",
  "scope.missing.folder": "Verbundener Ordner",
  "scope.missing.chooseFolder": "Verbundenen Ordner auswählen",
  "scope.missing.title": "Fehlende Belege",
  "scope.missing.count": "Keiko hat {count} gemeldete Datei(en) nicht gelesen.",
  "scope.missing.help": "So funktioniert die Suche in verbundenen Dateien",
  "scope.missing.failed": "Die Datei konnte nicht in den Bereich aufgenommen werden.",
  "chat.earlier.show": "Frühere Nachrichten anzeigen",
  "chat.earlier.loading": "Frühere Nachrichten werden geladen…",
  "chat.earlier.loaded": "Frühere Nachrichten geladen.",
  "chat.history.purge": "Dauerhaft löschen",
  "chat.history.renameEmptyTitle": "Titel darf nicht leer sein.",
  "chat.history.renameFailed": "Umbenennen fehlgeschlagen.",
  "chat.history.bulkDeleteFailed":
    "{count} ausgewählte Chats konnten nicht gelöscht werden: {detail}",
  "chat.history.deleteFailed": "Löschen fehlgeschlagen: {detail}",
  "chat.history.loadFailed": "Die Chats konnten nicht geladen werden.",
  "chat.history.restoreFailed": "Wiederherstellen fehlgeschlagen: {detail}",
  "chat.regenerate.versionSelector": "Antwortversion",
  "chat.regenerate.version": "Version {version}",
  "chat.regenerate.versionCurrent": "Version {version} (aktuell)",
  "chat.regenerate.versionSummary": "Version {version} von {count}",
  "commandPalette.title": "Befehle",
  "commandPalette.description": "Wähle einen Arbeitsbereichs- oder Editorbefehl.",
  "commandPalette.query": "Befehlssuche",
  "commandPalette.placeholder": "Befehl ausführen...",
  "commandPalette.empty": "Keine passenden Befehle.",
  "commandPalette.result.singular": "{count} Befehl",
  "commandPalette.result.plural": "{count} Befehle",
  "commitComposer.hint.selectRepository": "Wähle ein Repository zum Committen.",
  "commitComposer.hint.stageChanges":
    "Änderungen bereitstellen, um einen Commit-Entwurf vorzubereiten.",
  "commitComposer.hint.enterSummary": "Gib eine Commit-Zusammenfassung ein.",
  "commitComposer.hint.waitPreview": "Warte auf die Commit-Richtlinienvorschau.",
  "commitComposer.hint.waitStaging": "Warte, bis das Staging abgeschlossen ist.",
  "commitComposer.hint.createBranchForProtected":
    "Erstelle vor dem Committen einen Arbeitsbranch für diesen geschützten Branch.",
  "commitComposer.hint.resolvePolicy":
    "Behebe die nachfolgenden Commit-Richtlinienprobleme, um zu committen.",
  "commitComposer.hint.commitsStaged":
    "Committet die vorgemerkten Änderungen in den aktuellen Branch.",
  "commitComposer.action.createPullRequest": "Pull Request erstellen",
  "commitComposer.action.merge": "Mergen…",
  "commitComposer.action.commit": "Commit",
  "commitComposer.preview.operationTitle": "Unfertige Git-Operation",
  "commitComposer.action.commitTo": "In {branch} committen",
  "commitComposer.action.createBranchFirst": "Zuerst Branch erstellen",
  "commitComposer.action.useDraft": "Commit-Entwurf übernehmen",
  "commitComposer.action.generateDraft": "Mit Keiko erzeugen",
  "commitComposer.action.generatingDraft": "Keiko erzeugt…",
  "commitComposer.action.copyDraft": "Commit-Entwurf kopieren",
  "commitComposer.field.summary": "Zusammenfassung",
  "commitComposer.field.summaryPlaceholder": "Kurze Zusammenfassung der Änderung",
  "commitComposer.field.description": "Beschreibung",
  "commitComposer.field.descriptionPlaceholder": "Optional — Absicht und Verifikation erläutern",
  "commitComposer.preview.unavailable": "Vorschau nicht verfügbar",
  "commitComposer.preview.retry": "Vorschau erneut versuchen",
  "commitComposer.preview.policyActionNeeded": "Richtlinie: Aktion erforderlich",
  "commitComposer.preview.meetsPolicy": "Erfüllt die Commit-Richtlinie",
  "commitComposer.preview.protectedBranchTitle": "Aktueller Branch ist geschützt",
  "commitComposer.preview.protectedBranchDetail":
    "Erstelle einen Branch von {branch}, committe dort und öffne danach einen Pull Request.",
  "commitComposer.preview.noBranchTitle": "Kein Branch ausgecheckt",
  "commitComposer.preview.noBranchDetail":
    "Erstelle hier einen Branch, committe dort und öffne danach einen Pull Request.",
  "commitComposer.preview.policyBlocked":
    "Dieser Commit wird durch die Repository-Richtlinie blockiert.",
  "commitComposer.preview.summary": "{files} vorgemerkte {fileNoun} in {areas} {areaNoun}{tests}",
  "commitComposer.preview.fileSingular": "Datei",
  "commitComposer.preview.filePlural": "Dateien",
  "commitComposer.preview.areaSingular": "Bereich",
  "commitComposer.preview.areaPlural": "Bereichen",
  "commitComposer.preview.touchesTestsSuffix": " · betrifft Tests",
  "commitComposer.preview.suggestedPrefix": "Empfohlenes Präfix:",
  "commitComposer.draft.title": "Commit-Entwurf",
  "commitComposer.draft.detail": "Prüfe oder bearbeite diese Nachricht vor dem Commit.",
  "commitComposer.draft.subject": "Betreff",
  "commitComposer.draft.body": "Textkörper",
  "commitComposer.draft.stagedChanged":
    "Die vorgemerkten Änderungen haben sich geändert. Erzeuge einen Entwurf für die aktuelle Auswahl.",
  "commitComposer.draft.otherCheckout":
    "Diese Nachricht gehört zum vorherigen Checkout. Kopiere den gewünschten Text, bevor du die lokale Änderung verwirfst.",
  "commitComposer.draft.editsKept":
    "Deine Eingaben wurden beibehalten. Der erzeugte Entwurf wurde verworfen.",
  "commitComposer.draft.applied":
    "Der Commit-Entwurf wurde in Zusammenfassung und Beschreibung eingefügt.",
  "commitComposer.error.draftRepositoryRoot":
    "Öffne das Hauptverzeichnis des Repositorys in Git, um einen Entwurf für alle vorgemerkten Änderungen zu erzeugen.",
  "commitComposer.error.draftWorktreeUnavailable":
    "Keiko konnte nicht alle vorgemerkten Änderungen für den Entwurf lesen. Du kannst die Commit-Nachricht manuell eingeben.",
  "commitComposer.draft.generateHint":
    "Keiko liest die vorgemerkten Änderungen erst, wenn du diesen Button klickst.",
  "commitComposer.draft.unavailable":
    "Diese Repository-Richtlinie benötigt Angaben, die Keiko nicht sicher entwerfen kann.",
  "commitComposer.error.draftFailed": "Keiko konnte keinen Commit-Entwurf erzeugen.",
  "commitComposer.error.draftPathDenied":
    "Eine vorgemerkte Datei ist geschützt, deshalb sendet Keiko keine der vorgemerkten Änderungen an ein Modell. Entferne die geschützte Datei aus den vorgemerkten Änderungen oder schreibe die Nachricht selbst.",
  "commitComposer.error.draftNoChanges":
    "Merke mindestens eine Änderung vor, bevor Keiko eine Commit-Nachricht entwerfen soll.",
  "commitComposer.error.draftModelUnavailable":
    "Für einen Commit-Entwurf ist kein passendes Modell verfügbar. Aktiviere ein Modell unter Einstellungen > Modelle oder schreibe die Nachricht selbst.",
  "commitComposer.error.draftContextTooLarge":
    "Die ausgewählten Änderungen sind zu groß für das Kontextfenster dieses Modells. Wähle ein Modell mit größerem Kontextfenster oder merke weniger Änderungen vor.",
  "commitComposer.error.draftInvalidOutput":
    "Der Entwurf von Keiko hat die Prüfung nicht bestanden. Versuche es erneut oder schreibe die Nachricht selbst.",
  "commitComposer.error.draftAuthorityRevoked":
    "Keiko hat keinen Zugriff mehr auf diesen Arbeitsbereich, deshalb wurde kein Entwurf erzeugt.",
  "commitComposer.error.draftTimedOut":
    "Das Gateway hat nicht rechtzeitig geantwortet; der Entwurf wurde nicht erstellt. Versuche es erneut oder schreibe die Nachricht selbst.",
  "commitComposer.error.draftOutputExhausted":
    "Das Modell von Keiko hat sein gesamtes Ausgabebudget mit dem Nachdenken über die Änderung verbraucht und keinen Entwurf erzeugt. Versuche es erneut oder schreibe die Nachricht selbst.",
  "commitComposer.copy.copied": "Kopiert",
  "commitComposer.copy.failed": "Kopieren fehlgeschlagen",
  "commitComposer.preview.messageViolations": "Verstöße gegen Nachrichtenrichtlinie",
  "commitComposer.preview.qualityWarnings": "Hinweise",
  "commitComposer.preview.preflightFindings": "Prüfungen",
  "commitComposer.preflight.branchProtectionUnavailable":
    "Remote-Branch-Regeln konnten nicht gelesen werden",
  "commitComposer.preflight.signedCommitsRequired":
    "Dieser Branch verlangt signierte Commits. Keiko signiert diesen Commit; richte vorher die Commit-Signierung ein (Signaturschlüssel und commit.gpgsign), sonst schlägt der Commit fehl",
  "commitComposer.warning.mixed-scope": "Gemischter Umfang — Änderungen betreffen mehrere Bereiche",
  "commitComposer.warning.wip-marker": "Work-in-Progress-Markierung im Betreff",
  "commitComposer.warning.large-change": "Große Änderung — viele Dateien vorgemerkt",
  "commitComposer.warning.empty-body": "Kein Commit-Textkörper",
  "commitComposer.warning.non-conventional-subject": "Der Betreff ist kein Conventional-Commit-Typ",
  "commitComposer.violation.empty-subject": "Die Betreffzeile ist leer",
  "commitComposer.violation.missing-conventional-prefix":
    "Präfix für den Conventional-Commit-Typ fehlt",
  "commitComposer.violation.disallowed-type": "Der Commit-Typ ist nicht erlaubt",
  "commitComposer.violation.subject-too-long": "Die Betreffzeile ist zu lang",
  "commitComposer.violation.missing-issue-key": "Der erforderliche Issue-Schlüssel fehlt",
  "commitComposer.violation.missing-signoff": "Der Signed-off-by-Trailer fehlt",
  "commitComposer.violation.message-too-large":
    "Die Commit-Nachricht ist zu groß (mehr als 64 KiB)",
  "gitClientWindow.error.noRepository": "Wähle zuerst ein Repository aus.",
  "promptEnhancer.error.cancelled": "Anfrage abgebrochen.",
  "promptEnhancer.error.failed":
    "Die Prompt-Verbesserung ist fehlgeschlagen. Bitte versuche es erneut.",
  "promptEnhancer.error.enterDraft": "Gib einen Prompt-Entwurf zur Verbesserung ein.",
  "promptEnhancer.context.noFilesSource": "Keine verbundene Datei-Quelle",
  "promptEnhancer.context.connectedSource": "Verbundene Quelle",
  "promptEnhancer.context.connectedSources": "{count} verbundene Quellen",
  "promptEnhancer.context.title": "Grounding-Kontext",
  "promptEnhancer.context.changed":
    "Der Grounding-Kontext hat sich geändert. Generiere neu, um dieses Prüfarbeitsprodukt zu aktualisieren.",
  "promptEnhancer.analysis.task": "Aufgabe",
  "promptEnhancer.analysis.domain": "Domäne",
  "promptEnhancer.analysis.criticality": "Kritikalität",
  "promptEnhancer.analysis.profile": "Profil",
  "promptEnhancer.analysis.input": "Eingabe",
  "promptEnhancer.analysis.chars": "{count} Zeichen",
  "promptEnhancer.analysis.promptTokens": "Prompt-Tokens",
  "promptEnhancer.analysis.tokenEstimate": "~{count} Tokens",
  "promptEnhancer.analysis.ariaLabel": "Analyse der Prompt-Verbesserung",
  "promptEnhancer.routing.deterministic": "Deterministische Verbesserung",
  "promptEnhancer.routing.modelEnhanced": "Durch Modell verbessert: {model}",
  "promptEnhancer.routing.modelFallback": "Modell-Fallback: deterministische Ausgabe ({reason})",
  "promptEnhancer.routing.modelUnavailable":
    "Ausgewähltes Modell nicht verfügbar — deterministische Ausgabe",
  "promptEnhancer.safety.title": "Sicherheit",
  "promptEnhancer.safety.decision": "Entscheidung:",
  "promptEnhancer.safety.verification": "Verifikation:",
  "promptEnhancer.safety.humanReview": "Menschliche Prüfung:",
  "promptEnhancer.safety.reviewWarning":
    "Dieser Prompt muss vor jeder nachgelagerten Verwendung durch einen Menschen geprüft werden.",
  "promptEnhancer.safety.rejectedWarning":
    "Dieser Prompt wurde von der Sicherheitsprüfung abgelehnt und darf nicht verwendet werden.",
  "promptEnhancer.safety.findings": "Sicherheitsbefunde",
  "promptEnhancer.safety.leastPrivilege": "Least-Privilege-Einschränkungen",
  "promptEnhancer.common.required": "erforderlich",
  "promptEnhancer.common.notRequired": "nicht erforderlich",
  "promptEnhancer.common.optional": "optional",
  "promptEnhancer.grounding.title": "Grounding-Plan",
  "promptEnhancer.grounding.ready": "Grounding-Bereitschaft: verbundener Kontext verfügbar",
  "promptEnhancer.grounding.unavailable":
    "Grounding-Bereitschaft: nicht verfügbar — verbinde ein Datei-Fenster und generiere neu, um diesen Prompt als Grounding-bereit zu markieren.",
  "promptEnhancer.grounding.notRequired": "Grounding-Bereitschaft: nicht erforderlich",
  "promptEnhancer.grounding.meta":
    "Strategie: {strategy} / {requirement} / Zitate: {discipline} ({granularity})",
  "promptEnhancer.grounding.sourcePriority": "Quellenpriorität",
  "promptEnhancer.grounding.requiredSuffix": " (erforderlich)",
  "promptEnhancer.evidence.fingerprint": "Evidenz-Fingerabdruck:",
  "promptEnhancer.evidence.manifest": "Manifest:",
  "promptEnhancer.evidence.manifestAriaLabel": "Evidenzmanifest der Prompt-Verbesserung {id}",
  "promptEnhancer.evidence.notRecorded": " Manifest nicht aufgezeichnet.",
  "promptEnhancer.scorecards.title": "Kandidaten-Scorecards",
  "promptEnhancer.scorecards.score": "Bewertung",
  "promptEnhancer.scorecards.tokens": "Token",
  "promptEnhancer.scorecards.winner": "Gewinner",
  "promptEnhancer.rejections.title": "Abgelehnte Kandidaten",
  "promptEnhancer.rejections.candidate": "Kandidat",
  "promptEnhancer.rejections.reason": "Grund",
  "promptEnhancer.rejections.notScored": "Nicht bewertet",
  "promptEnhancer.rejections.reason.lowerAggregateScore":
    "Niedriger bewertet als der ausgewählte Kandidat",
  "promptEnhancer.rejections.reason.lowerTieBreakRank":
    "Deterministischen Gleichstandsentscheid verloren",
  "promptEnhancer.rejections.reason.exceededTokenBudget": "Token-Budget überschritten",
  "promptEnhancer.rejections.reason.duplicateCandidate": "Duplikat eines anderen Kandidaten",
  "promptEnhancer.rejections.reason.safetyFloorNotPreserved":
    "Erforderliches Sicherheitsniveau nicht beibehalten",
  "promptEnhancer.rejections.reason.safetyValidationFailed":
    "Von der Sicherheitsvalidierung abgelehnt",
  "promptEnhancer.rejections.reason.profilePreferenceNotMatched":
    "Entspricht nicht der ausgewählten Profilpräferenz",
  "promptEnhancer.section.role": "Rolle",
  "promptEnhancer.section.objective": "Ziel",
  "promptEnhancer.section.context": "Kontext",
  "promptEnhancer.section.noAdditionalContext": "Kein zusätzlicher Kontext.",
  "promptEnhancer.section.assumptions": "Annahmen",
  "promptEnhancer.section.clarificationQuestions": "Klärungsfragen",
  "promptEnhancer.section.noClarifications": "Keine Klärungen oder Annahmen erforderlich.",
  "promptEnhancer.section.steps": "Schritte",
  "promptEnhancer.section.constraints": "Einschränkungen",
  "promptEnhancer.section.outputSchema": "Ausgabeschema",
  "promptEnhancer.section.format": "Format:",
  "promptEnhancer.section.structuredSuffix": " / strukturiert",
  "promptEnhancer.section.qualityCriteria": "Qualitätskriterien",
  "promptEnhancer.section.uncertaintyHandling": "Umgang mit Unsicherheit",
  "promptEnhancer.section.safetyRules": "Sicherheitsregeln",
  "promptEnhancer.status.enhancing": "Prompt wird verbessert...",
  "promptEnhancer.status.waitingForDraft": "Warten auf Entwurf",
  "promptEnhancer.status.ready": "Bereit",
  "promptEnhancer.copy.copyingStatus": "Gerenderter Prompt wird kopiert...",
  "promptEnhancer.copy.copied": "In die Zwischenablage kopiert.",
  "promptEnhancer.copy.failed":
    "Zugriff auf die Zwischenablage fehlgeschlagen. Wähle den Text manuell aus und verwende Cmd/Strg+C.",
  "promptEnhancer.model.deterministicOnly": "Nur deterministisch (kein Modell)",
  "promptEnhancer.profile.auto": "Automatisch (empfohlen)",
  "promptEnhancer.profile.fast": "Schnell",
  "promptEnhancer.profile.precise": "Präzise",
  "promptEnhancer.profile.research": "Recherche",
  "promptEnhancer.profile.creative": "Kreativ",
  "promptEnhancer.profile.technical": "Technisch",
  "promptEnhancer.profile.safety-critical": "Sicherheitskritisch",
  "promptEnhancer.profile.agentic": "Agentisch",
  "promptEnhancer.strategy.clarify": "Klärungsfragen stellen",
  "promptEnhancer.strategy.assume": "Explizite Annahmen formulieren",
  "promptEnhancer.header.eyebrow": "Gesteuerter Prompt-Arbeitsbereich",
  "promptEnhancer.header.title": "Prompt-Verbesserung",
  "promptEnhancer.header.reviewBeforeUse": "Vor Verwendung prüfen",
  "promptEnhancer.field.rawPrompt": "Roher Prompt",
  "promptEnhancer.field.draftPlaceholder":
    "Beschreibe die Aufgabe, für die du einen starken Prompt benötigst...",
  "promptEnhancer.controls.ariaLabel": "Steuerelemente der Verbesserung",
  "promptEnhancer.controls.missingInformation": "Fehlende Informationen",
  "promptEnhancer.controls.model": "Verbesserungsmodell",
  "promptEnhancer.action.enhancing": "Wird verbessert...",
  "promptEnhancer.action.enhance": "Prompt verbessern",
  "promptEnhancer.action.clearAriaLabel": "Prompt-Arbeitsbereich leeren",
  "promptEnhancer.action.clear": "Leeren",
  "promptEnhancer.result.eyebrow": "Prüfarbeitsprodukt",
  "promptEnhancer.result.title": "Verbesserter Prompt",
  "promptEnhancer.result.baselineNote":
    "Das Modell hat diesen Prompt neu geschrieben. Profil, strukturierte Abschnitte und Kandidaten-Scorecards unten beschreiben die deterministische Basis, aus der er verfeinert wurde, nicht den oben gerenderten Prompt.",
  "promptEnhancer.rendered.title": "Gerenderter Prompt",
  "promptEnhancer.rendered.ariaLabel": "Text des gerenderten Prompts",
  "promptEnhancer.action.copying": "Wird kopiert...",
  "promptEnhancer.action.copy": "Gerenderten Prompt kopieren",
  "promptEnhancer.empty.ariaLabel": "Leerer Zustand der Prompt-Verbesserung",
  "promptEnhancer.empty.message": "Noch kein verbesserter Prompt.",

  "gitDelivery.state.ready-to-execute": "Bereit zur Ausführung",
  "gitDelivery.state.waiting-for-approval": "Warten auf Genehmigung",
  "gitDelivery.state.blocked": "Blockiert",
  "gitDelivery.necessity.not-required": "Optional",
  "gitDelivery.necessity.required": "Verpflichtend",
  "gitDelivery.necessity.impossible": "Unmöglich",
  "gitDelivery.risk.local-mutation": "Lokale Mutation",
  "gitDelivery.risk.publish": "Veröffentlichen",
  "gitDelivery.risk.protected-or-merge": "Geschützt oder Merge",
  "gitDelivery.risk.recovery-or-rewrite": "Wiederherstellung oder Umschreiben",
  "gitDelivery.blockedCause.policy": "Durch Richtlinie blockiert",
  "gitDelivery.blockedCause.preflight": "Durch Vorabprüfung blockiert",
  "gitDelivery.blockedCause.provider-not-ready": "Provider nicht bereit",
  "gitDelivery.blockerSource.preflight": "Vorabprüfung",
  "gitDelivery.blockerSource.policy": "Richtlinie",
  "gitDelivery.blockerSource.provider": "Provider",
  "gitDelivery.blockerSeverity.blocking": "Blockierend",
  "gitDelivery.blockerSeverity.advisory": "Hinweis",
  "gitDelivery.remediation.user-actionable": "Du kannst dies beheben",
  "gitDelivery.remediation.internal": "Wird intern behandelt",
  "gitDelivery.blockReason.authority-denied":
    "Die Laufzeitberechtigung erlaubt diese Aktion nicht mehr",
  "gitDelivery.blockReason.checkout-busy":
    "Ein anderer Vorgang verwendet diesen Checkout. Versuche es gleich erneut.",
  "gitDelivery.blockReason.policy-pack-blocked": "Durch das Richtlinienpaket abgelehnt",
  "gitDelivery.blockReason.protected-branch": "Ziel ist ein geschützter Branch",
  "gitDelivery.blockReason.provider-capability-absent": "Erforderliche Provider-Fähigkeit fehlt",
  "gitDelivery.blockReason.approval-expired": "Die erteilte Genehmigung ist abgelaufen",
  "gitDelivery.blockReason.risk-class-ceiling":
    "Überschreitet die erlaubte Risikoklassenobergrenze",
  "gitDelivery.blockReason.no-applicable-rule": "Keine anwendbare Richtlinienregel (Fail-Closed)",
  "gitDelivery.blockReason.approver-not-authorized":
    "Freigebende Identität steht nicht auf der Liste der zulässigen Freigeber",
  "gitDelivery.blockReason.head-hash-mismatch":
    "HEAD des Arbeitsbaums stimmt nicht mit dem erwarteten Commit überein",
  "gitDelivery.policyDecision.allowed": "Erlaubt",
  "gitDelivery.policyDecision.blocked": "Blockiert",
  "gitDelivery.policyDecision.approval-gated": "Genehmigung erforderlich",
  "gitDelivery.policyDecision.constrained": "Innerhalb der Einschränkungen erlaubt",
  "gitDelivery.recoveryHint.retry": "Aktion erneut versuchen",
  "gitDelivery.recoveryHint.stage-changes": "Änderungen bereitstellen",
  "gitDelivery.recoveryHint.configure-upstream": "Upstream-Branch konfigurieren",
  "gitDelivery.recoveryHint.configure-signing": "Commit-Signierung konfigurieren",
  "gitDelivery.recoveryHint.resolve-conflicts": "Konflikte lösen",
  "gitDelivery.recoveryHint.abort-in-progress-operation": "Laufende Operation abbrechen",
  "gitDelivery.recoveryHint.request-approval": "Genehmigung anfordern",
  "gitDelivery.recoveryHint.adjust-policy-target": "Richtlinienziel anpassen",
  "gitDelivery.recoveryHint.recover-via-strategy":
    "Über eine gesteuerte Strategie wiederherstellen",
  "gitDelivery.recoveryHint.wait-for-provider": "Auf den Provider warten",
  "gitDelivery.recoveryStrategy.soft-reset": "Soft Reset",
  "gitDelivery.recoveryStrategy.mixed-reset": "Mixed Reset",
  "gitDelivery.recoveryStrategy.stash-and-reset": "Stash und Reset",
  "gitDelivery.recoveryStrategy.restore-index": "Index wiederherstellen",
  "gitDelivery.constraint.branchPattern": "Branch-Muster: {patterns}",
  "gitDelivery.constraint.protectedBranch": "Geschützte Branches: {patterns}",
  "gitDelivery.constraint.providerCapability": "Erfordert Provider-Fähigkeit: {capability}",
  "gitDelivery.constraint.riskCeiling": "Risikoklassenobergrenze: {risk}",
  "gitDelivery.error.unexpected": "Ein unerwarteter Fehler ist aufgetreten.",
  "gitDelivery.remote.touchesRemote": "Betrifft das Remote-Repository",
  "gitDelivery.remote.localOnly": "Nur lokal",
  "gitDelivery.remote.createBranch": "Würde einen Remote-Branch erstellen",
  "gitDelivery.remote.forcePublish": "Würde eine erzwungene Veröffentlichung durchführen",
  "gitDelivery.remote.triggerChecks": "Würde Prüfungen auslösen",
  "gitDelivery.preview.affectedBranch": "Betroffener Branch",
  "gitDelivery.preview.baseBranch": "Basis-Branch",
  "gitDelivery.preview.remoteBranch": "Remote-Branch",
  "gitDelivery.preview.filesAffected": "Betroffene Dateien",
  "gitDelivery.preview.bytesDelta": "Byte-Differenz",
  "gitDelivery.preview.pullRequest":
    "Pull Request: {status}{draft} · {received} von {required} Genehmigungen",
  "gitDelivery.preview.draftSuffix": " (Entwurf)",
  "gitDelivery.preview.mergeReadiness": "Merge-Bereitschaft: {state}",
  "gitDelivery.preview.readyToMerge": "Bereit zum Mergen",
  "gitDelivery.preview.notReadyToMerge": "Nicht bereit zum Mergen",
  "gitDelivery.preview.approvals": "{received} von {required} Genehmigungen",
  "gitDelivery.preview.branchProtection":
    "Branch-Schutz: {reviews} erforderliche Reviews, {checks} erforderliche Prüfungen, {signatures}",
  "gitDelivery.preview.signaturesRequired": "Signierte Commits erforderlich",
  "gitDelivery.preview.signaturesNotRequired": "Signierte Commits nicht erforderlich",
  "gitDelivery.preview.checks":
    "Erforderliche Prüfungen: {status} ({passing} erfolgreich, {failing} fehlgeschlagen, {pending} ausstehend von {total})",
  "gitDelivery.preview.informationalChecks":
    "Informative Prüfungen: {status} ({passing} erfolgreich, {failing} fehlgeschlagen, {pending} ausstehend von {total})",
  "gitDelivery.preview.ariaLabel": "Aktionsvorschau",
  "gitDelivery.preview.title": "Vorschau",
  "gitDelivery.preview.action": "Aktion",
  "gitDelivery.preview.risk": "Risiko",
  "gitDelivery.preview.riskValue": "{risk} (Schweregrad {severity})",
  "gitDelivery.preview.remoteImpact": "Remote-Auswirkung",
  "gitDelivery.approval.ariaLabel": "Genehmigung und Richtlinie",
  "gitDelivery.approval.title": "Genehmigung",
  "gitDelivery.approval.satisfiedSuffix": " · erfüllt",
  "gitDelivery.approval.unsatisfiedSuffix": " · noch nicht erfüllt",
  "gitDelivery.approval.policyDecision": "Richtlinienentscheidung",
  "gitDelivery.approval.reason": "Grund",
  "gitDelivery.approval.requiredApprovers": "Erforderliche Genehmigende",
  "gitDelivery.approval.constraints": "Einschränkungen",
  "gitDelivery.approval.constraintsAriaLabel": "Richtlinieneinschränkungen",
  "gitDelivery.blocker.ariaLabel": "{severity}er Blocker aus {source}: {code}. {remediation}.",
  "gitDelivery.blocked.ariaLabel": "Details der Blockierung",
  "gitDelivery.blocked.title": "Blockiert",
  "gitDelivery.blocked.conditions": "Blockierende Bedingungen",
  "gitDelivery.recovery.ariaLabel": "Wiederherstellungshinweise",
  "gitDelivery.recovery.title": "Wiederherstellung",
  "gitDelivery.recovery.listAriaLabel": "Liste der Wiederherstellungshinweise",
  "gitDelivery.recovery.strategy": "Empfohlene Strategie: {strategy}",
  "gitDelivery.recovery.strategySentence": " Empfohlene Strategie: {strategy}.",
  "gitDelivery.title": "Git-Auslieferung",
  "gitDelivery.state.label": "Status: {state}",
  "gitDelivery.state.announcement": "Git-Auslieferungsaktion {id} ist {state}.",
  "gitDelivery.action.reject": "Ablehnen",
  "gitDelivery.action.approve": "Genehmigen",
  "gitDelivery.action.confirm": "Bestätigen",
  "gitDelivery.action.retry": "Erneut versuchen",
  "gitDelivery.empty": "Keine Git-Auslieferungsaktion zur Prüfung.",
  "gitDelivery.loading.announcement": "Git-Auslieferungsaktionsblatt wird geladen…",
  "gitDelivery.loading.visible": "Wird geladen…",
  "searchPanel.action.applyReviewedReplace": "Geprüfte Ersetzung anwenden",
  "searchPanel.action.applyReviewedReplaceInRoot": "Geprüfte Ersetzung in {rootLabel} anwenden",
  "searchPanel.action.previewReplace": "Ersetzungsvorschau anzeigen",
  "searchPanel.domain.symbols": "Symbole",
  "searchPanel.domain.text": "Text",
  "searchPanel.error.allRootsFailed": "Die Workspace-Suche ist für alle Roots fehlgeschlagen.",
  "searchPanel.error.applyFailed": "Die Anwendung der Workspace-Ersetzung ist fehlgeschlagen.",
  "searchPanel.error.invalidRegex": "Der reguläre Ausdruck ist ungültig.",
  "searchPanel.error.insertionPreviewChanged":
    "Eine Datei hat sich nach der Ersetzungsvorschau geändert. Erstelle die Vorschau erneut.",
  "searchPanel.error.previewFailed": "Die Ersetzungsvorschau ist fehlgeschlagen.",
  "searchPanel.error.searchFailed": "Die Workspace-Suche ist fehlgeschlagen.",
  "searchPanel.field.excludeGlob": "Ausschluss-Glob",
  "searchPanel.field.excludeGlobPlaceholder": "dist/**",
  "searchPanel.field.includeGlob": "Einschluss-Glob",
  "searchPanel.field.includeGlobPlaceholder": "src/**/*.ts",
  "searchPanel.field.replacement": "Ersetzung",
  "searchPanel.field.replacementPlaceholder": "Ersetzungstext",
  "searchPanel.group.searchDomain": "Suchbereich",
  "searchPanel.group.searchMode": "Suchmodus",
  "searchPanel.input.ariaLabel": "Dateien und Symbole durchsuchen",
  "searchPanel.input.placeholder": "Workspace-Dateien durchsuchen",
  "searchPanel.label.workspaceSearch": "Workspace-Suche",
  "searchPanel.mode.literal": "Wörtlich",
  "searchPanel.mode.regex": "Regex",
  "searchPanel.noProjectSelected": "Kein Workspace ausgewählt",
  "searchPanel.option.caseSensitive": "Groß-/Kleinschreibung beachten",
  "searchPanel.option.matchWholeWord": "Nur ganzes Wort",
  "searchPanel.replace.appliedSummary": "{count} Dateien angewendet.{suffix}",
  "searchPanel.replace.computingMulti": "Ersetzungsvorschauen pro Root werden berechnet…",
  "searchPanel.replace.computingSingle": "Ersetzungsvorschau wird berechnet…",
  "searchPanel.replace.conflictsMoreSuffix": ", {count} weitere",
  "searchPanel.replace.conflictsSuffix": " {count} Dateien melden Konflikte.{conflicts}",
  "searchPanel.replace.conflictsSummary": " Konflikte: {listed}{remaining}.",
  "searchPanel.replace.multiErrorsSuffix": " {count} Roots nicht verfügbar.",
  "searchPanel.replace.multiReady":
    "{count} Root-Vorschauen bereit. Jeden Root einzeln prüfen und anwenden.{errors}",
  "searchPanel.replace.noPreviewComputed": "Es wurde noch keine Ersetzungsvorschau berechnet.",
  "searchPanel.replace.omittedSuffix": " {count} Dateien ausgelassen.",
  "searchPanel.replace.openBufferRecovery":
    " Prüfe und speichere ungespeicherte Änderungen im Editor und öffne dann erneut die Vorschau.",
  "searchPanel.replace.rootPrefixedStatus": "{rootLabel}: {message}",
  "searchPanel.replace.searchLimitSuffix":
    " Die Suche hat nicht jeden Treffer erfasst; diese Vorschau ist möglicherweise unvollständig.",
  "searchPanel.replace.summary": "{editCount} Ersetzungen in {fileCount} Dateien.{omitted}",
  "searchPanel.rootErrors.one": "Ein Root konnte nicht {operation} werden.",
  "searchPanel.rootErrors.operationPreviewed": "in der Vorschau geprüft",
  "searchPanel.rootErrors.operationSearched": "durchsucht",
  "searchPanel.rootErrors.some": "Einige Roots konnten nicht {operation} werden.",
  "searchPanel.status.acrossRootsSuffix": " über {count} Roots",
  "searchPanel.status.enterQuery": "Suchbegriff eingeben, um den aktiven Workspace zu durchsuchen.",
  "searchPanel.status.noMatches": "Keine passenden Dateien gefunden.",
  "searchPanel.status.readyToSearch": "Bereit zur Suche.",
  "searchPanel.status.results":
    "{count} Treffer{roots} in {filesScanned} durchsuchten Dateien.{suffix}",
  "searchPanel.status.resultsCappedSuffix":
    " Die Ergebnisse wurden begrenzt; Suchbegriff eingrenzen.",
  "searchPanel.status.resultsCappedPerRootSuffix":
    " Ergebnisse werden pro Root begrenzt und bis zum Workspace-Limit fair zusammengeführt; Suchbegriff eingrenzen.",
  "searchPanel.status.searching": "Workspace wird durchsucht…",
  "searchPanel.status.searchingRoots": "Workspace-Roots werden durchsucht…",
  "searchPanel.status.selectWorkspace": "Vor der Suche einen Workspace auswählen.",
  "searchPanel.symbol.enclosingSuffix": " in {enclosing}",
  "gatewaySetup.cert.title": "Keiko kann dem Zertifikat dieses Gateways nicht vertrauen",
  "gatewaySetup.cert.text":
    "Keine diesem Computer bekannte Stelle hat es ausgestellt. Füge das Firmenzertifikat hinzu. Danach verbindet Keiko erneut.",
  "gatewaySetup.cert.add": "Zertifikat hinzufügen",
  "gatewaySetup.cert.checking": "Zertifikat wird geprüft…",
  "gatewaySetup.cert.confirmTitle": "Diesem Zertifikat vertrauen?",
  "gatewaySetup.cert.issuer": "Ausgestellt von: {issuer}",
  "gatewaySetup.cert.validTo": "Gültig bis: {date}",
  "gatewaySetup.cert.address": "Gilt nur für: {address}",
  "gatewaySetup.cert.scope":
    "Keiko nutzt es für Modellaufrufe an diese Adresse und für nichts sonst.",
  "gatewaySetup.cert.trust": "Vertrauen und verbinden",
  "gatewaySetup.cert.another": "Andere Datei wählen",
  "gatewaySetup.cert.connect": "Verbinden",
  "gatewaySetup.cert.added": "Firmenzertifikat hinzugefügt",
  "gatewaySetup.cert.addedText": "Gilt für die Adresse deines Gateways.",
  "gatewaySetup.cert.remove": "Zertifikat entfernen",
  "gatewaySetup.cert.removed": "Firmenzertifikat entfernt",
  "gatewaySetup.cert.removeFailed": "Keiko konnte das Zertifikat nicht entfernen",
  "gatewaySetup.cert.failed": "Keiko konnte das Zertifikat nicht prüfen",
  "gatewaySetup.cert.doesNotFit.title": "Dieses Zertifikat passt nicht",
  "gatewaySetup.cert.doesNotFit.text":
    "Das Zertifikat des Gateways stammt von einer anderen Stelle. Bitte die Administration um die richtige Datei.",
  "gatewaySetup.cert.wrongName.title": "Das Zertifikat des Gateways gilt für eine andere Adresse",
  "gatewaySetup.cert.wrongName.text": "Prüfe die Adresse.",
  "gatewaySetup.cert.expired.title": "Dieses Zertifikat ist abgelaufen",
  "gatewaySetup.cert.expired.text": "Bitte die Administration um ein aktuelles.",
  "gatewaySetup.cert.alreadyTrusted.title": "Dieser Computer vertraut dem Gateway bereits",
  "gatewaySetup.cert.alreadyTrusted.text": "Ein Zertifikat ist nicht nötig.",
  "gatewaySetup.cert.privateKey.title": "Diese Datei enthält einen privaten Schlüssel",
  "gatewaySetup.cert.privateKey.text":
    "Keiko nimmt nur das Zertifikat. Bitte um das Zertifikat allein.",
  "gatewaySetup.cert.notACertificate.title": "Diese Datei ist kein Zertifikat",
  "gatewaySetup.cert.notACertificate.text": "Wähle eine .pem-, .crt-, .cer- oder .der-Datei.",
  "gatewaySetup.cert.tooLarge.title": "Diese Datei ist zu groß für ein Zertifikat",
  "gatewaySetup.cert.tooLarge.text": "Wähle eine .pem-, .crt-, .cer- oder .der-Datei.",
  "gatewaySetup.cert.unreachable.title": "Keiko konnte das Zertifikat nicht prüfen",
  "gatewaySetup.cert.unreachable.text": "Prüfe Adresse und Proxy und versuche es erneut.",
  "gatewaySetup.upload.title": "Konfigurationsdatei laden",
  "gatewaySetup.upload.hint":
    "Du hast eine keiko.config.json? Lade sie und alle enthaltenen Felder werden ausgefüllt — die Datei bleibt auf diesem Rechner, und was sie nicht enthält (etwa den API-Token), ergänzt du unten.",
  "gatewaySetup.upload.action": "keiko.config.json laden",
  "gatewaySetup.upload.appliedOne": "Konfiguration geladen — 1 Feld unten ausgefüllt.",
  "gatewaySetup.upload.appliedMany": "Konfiguration geladen — {count} Felder unten ausgefüllt.",
  "gatewaySetup.upload.invalid": "Diese Datei ist keine lesbare Keiko-Konfiguration.",
  "gatewaySetup.upload.fileTooLarge": "Diese Datei überschreitet die unterstützten 256 KB.",
  "gatewaySetup.upload.unsupportedSetting":
    "Diese Datei enthält Einstellungen, die dieser Upload nicht abbilden kann — Chat-/Embedding-Provider-Optionen (Endpoint-Stil, API-Version, Output-Token-Parameter, Realtime-Auth-Modus, Voice-Profile), einen angepassten Circuit-Breaker oder einen Policy-Block wie Grounding, Reranker oder Egress. Trage diese Konfiguration manuell ein.",
  "gatewaySetup.upload.unsupportedKind":
    "Diese Datei enthält OCR-Provider, die dieser Upload nicht ausfüllen kann — trage diesen Abschnitt manuell ein und entferne ihn aus der Datei.",
  "gatewaySetup.upload.realtimeSkipped":
    "Das Realtime-Sprachmodell nutzt einen eigenen Endpoint und wurde nicht übernommen — ergänze es nach dem Speichern über die Sprach-Einstellungen.",
  "gatewaySetup.upload.voiceProfilesReduced":
    "Die Datei konfiguriert mehrere Ausgabestimmen; übernommen wurde die neutrale Stimme — die übrigen lassen sich später neu wählen.",
  "gatewaySetup.upload.voiceRetryTuningReset":
    "Die Datei stimmt Sprach-Wiederholversuche ab, die dieses Formular nicht übernehmen kann — beim Speichern gilt das Standard-Wiederholverhalten.",
  "gatewaySetup.badge.setup": "Modell-Gateway-Einrichtung",
  "gatewaySetup.badge.update": "Zugangsdaten aktualisieren",
  "gatewaySetup.ui.baseUrl": "Basis-URL",
  "gatewaySetup.ui.leaveBlankToKeep": "leer lassen, um zu behalten",
  "gatewaySetup.ui.apiToken": "API-Token",
  "gatewaySetup.ui.baseUrlReplacePlaceholder":
    "Nur ausfüllen, um die gespeicherte Gateway-URL zu ersetzen",
  "gatewaySetup.ui.apiTokenReplacePlaceholder":
    "Nur ausfüllen, um das gespeicherte Token zu ersetzen",
  "gatewaySetup.ui.apiTokenPlaceholder": "API-Token einfügen",
  "gatewaySetup.ui.apiKeyHeader": "API-Key-Header",
  "gatewaySetup.ui.headerPreservePlaceholder":
    "Leer lassen, um den gespeicherten Header zu behalten",
  "gatewaySetup.ui.requestTimeout": "Anfrage-Timeout (ms)",
  "gatewaySetup.ui.timeoutPreservePlaceholder":
    "Leer lassen, um das gespeicherte Timeout zu behalten",
  "gatewaySetup.ui.deploymentNames": "Deployment-Namen für Microsoft Foundry",
  "gatewaySetup.ui.deploymentNamesPlaceholder": "Deployment-Namen einfügen, einen pro Zeile",
  "gatewaySetup.ui.imageInputModels": "Modelle mit Bildeingabe",
  "gatewaySetup.ui.imageInputModelsPlaceholder":
    "Namen bildfähiger Modelle einfügen, einen pro Zeile",
  "gatewaySetup.ui.storedAria": "Gespeicherte Modell-Gateway-Zugangsdaten",
  "gatewaySetup.ui.gatewayUrl": "Gateway-URL",
  "gatewaySetup.ui.stored": "Gespeichert",
  "gatewaySetup.ui.configuredModels": "Konfigurierte Modelle",
  "gatewaySetup.ui.replaceGateway": "Modell-Gateway-Einstellungen ersetzen",
  "gatewaySetup.ui.modelGateway": "Modell-Gateway",
  "gatewaySetup.ui.blankKeepsStored": "Leere Gateway-Felder behalten den gespeicherten Wert.",
  "gatewaySetup.ui.baseUrlAndTokenRequired": "Basis-URL und API-Token sind erforderlich.",
  "gatewaySetup.ui.notConfigured": "Nicht konfiguriert",
  "gatewaySetup.ui.voiceModels": "Sprachmodelle",
  "gatewaySetup.ui.providerLocality": "Standort des Anbieters",
  "gatewaySetup.ui.figmaTitle": "Figma-Snapshot",
  "gatewaySetup.ui.figmaHint": "Optionale Zugangsdaten für den Connector.",
  "gatewaySetup.ui.figmaToken": "Figma-Zugriffstoken",
  "gatewaySetup.ui.figmaPreservePlaceholder":
    "Das gespeicherte Figma-Token bleibt erhalten, wenn das Feld leer ist",
  "gatewaySetup.ui.figmaPlaceholder": "Bei Bedarf ein schreibgeschütztes Figma-PAT einfügen",
  "gatewaySetup.ui.continue": "Weiter",
  "gatewaySetup.ui.testing": "Zugangsdaten werden geprüft…",
  "gatewaySetup.ui.testAndSave": "Prüfen & speichern",
  "gatewaySetup.ui.secretsNote":
    "Gespeicherte Geheimnisse bleiben lokal und werden nie an den Browser zurückgegeben. Wenn dein Browser diese Zugangsdaten als Passwort speichern möchte, lehne diese separate Browserabfrage ab. Unterstützte API-Key-Header: Authorization, X-Litellm-Key, X-Api-Key, api-key.",
  "gatewaySetup.ui.copy.titleUpdate": "Keiko-Zugangsdaten aktualisieren",
  "gatewaySetup.ui.copy.titleSetup": "Keiko mit deinen internen LLMs verbinden",
  "gatewaySetup.ui.copy.descriptionUpdate":
    "Lass gespeicherte Gateway-Felder leer, um den aktuellen Wert zu behalten. Keiko gibt vorhandene Geheimnisse nie an den Browser zurück.",
  "gatewaySetup.ui.copy.connectionCheckFailed":
    "Keiko konnte die gespeicherten Verbindungseinstellungen nicht prüfen. Starte Keiko neu, um sie vor dem Speichern erneut zu prüfen.",
  "gatewaySetup.ui.copy.connectionUnreadable":
    "Keiko konnte die gespeicherten Verbindungseinstellungen nicht lesen. Stelle die Konfigurationsdatei wieder her oder repariere sie und starte Keiko neu, bevor du eine neue Verbindung speicherst.",
  "gatewaySetup.ui.copy.descriptionSetup":
    "Keiko benötigt die interne Gateway-URL und das API-Token, bevor Chat und Agent-Workflows laufen können. Das Token wird einmal geprüft und nur auf diesem Rechner gespeichert.",
  "gatewaySetup.ui.copy.requirementsUpdate":
    "Gib mindestens ein Feld zum Aktualisieren ein. Leere gespeicherte Gateway-Felder behalten ihren aktuellen Wert.",
  "gatewaySetup.ui.copy.requirementsSetup": "Basis-URL und API-Token sind erforderlich.",
  "gatewaySetup.ui.success.figmaOnly": "Figma-Zugriffstoken geprüft.",
  "gatewaySetup.ui.success.gatewayAndFigma":
    "Modell-Gateway-Einstellungen aktualisiert und Figma-Zugriffstoken geprüft.",
  "gatewaySetup.ui.success.gateway": "Modell-Gateway-Einstellungen aktualisiert.",
  "gatewaySetup.voice.locality.azureFoundry": "Microsoft Foundry",
  "gatewaySetup.voice.locality.customerHosted": "Vom Kunden betrieben",
  "gatewaySetup.voice.locality.localOnly": "Nur lokal",
  "gatewaySetup.voice.locality.gatewayManaged": "Vom Gateway verwaltet (Standort unbekannt)",
  "gatewaySetup.voice.title": "Audio & Digital Twin",
  "gatewaySetup.voice.description":
    "Optionale Modelle für Diktat, Live-Unterhaltungen und vorgelesene Antworten.",
  "gatewaySetup.voice.guidance":
    "Keiko erkennt Audiomodelle am Gateway und verwendet dieselbe Verbindung. Fehlt ein Modell, trage unten seinen Deployment-Namen ein. Digital Twin funktioniert mit Spracherkennung, Chat und Sprachausgabe; natives Realtime ist optional. Für Sprachausgabe wird außerdem eine unterstützte Stimmen-ID benötigt. Eine separate Audio-Verbindung und natives Realtime findest du unter Erweitert.",
  "gatewaySetup.voice.advancedSettings":
    "Erweitert: natives Realtime oder separate Audio-Verbindung",
  "gatewaySetup.voice.selectedCapabilities":
    "Ausgewählte Funktionen: Diktieren {dictate} · Digital Twin {digitalVoice} · Vorlesen {readAloud}.",
  "gatewaySetup.voice.dictateDeployment": "Diktieren · Speech-to-Text-Deployment",
  "gatewaySetup.voice.realtimeDeployment": "Natives Realtime · Deployment",
  "gatewaySetup.voice.realtimeTranscriptionDeployment":
    "Natives Realtime · Live-Transkriptions-Deployment",
  "gatewaySetup.voice.realtimeTranscriptionDeploymentPlaceholder":
    "ihr-realtime-transkriptions-deployment",
  "gatewaySetup.voice.realtimeTranscriptionRequiredLabel": "mit Realtime erforderlich",
  "gatewaySetup.voice.realtimeTranscriptionRequired":
    "Gib das kompatible Live-Transkriptions-Deployment für dieses Realtime-Deployment ein.",
  "gatewaySetup.voice.realtimeRequired":
    "Ein Live-Transkriptions-Deployment erfordert ein ausdrückliches Realtime-Deployment.",
  "gatewaySetup.voice.deploymentRequired":
    "Gib mindestens ein ausdrückliches Voice-Deployment an: Speech-to-Text, Realtime mit Live-Transkription oder Speech Output.",
  "gatewaySetup.voice.realtimeAuthMode.label": "Realtime-Authentifizierung",
  "gatewaySetup.voice.realtimeAuthMode.apiKey": "API-Schlüssel",
  "gatewaySetup.voice.realtimeAuthMode.ephemeral": "Kurzlebiges Sitzungs-Token",
  "gatewaySetup.voice.endpointProtocolRestatementRequired":
    "Beim Ersetzen eines gespeicherten Audio-Endpunkts müssen Endpunkt-Stil und Realtime-Authentifizierung für den neuen Host erneut angegeben werden.",
  "gatewaySetup.voice.azureEndpointRequiresApiVersion":
    "Der Azure-Deployment-Pfad erfordert eine Audio-API-Version.",
  "gatewaySetup.voice.endpointStyle.label": "Audio-Endpunkt-Stil",
  "gatewaySetup.voice.apiVersion.label": "Audio-API-Version",
  "gatewaySetup.voice.protocol.optional": "optional",
  "gatewaySetup.voice.endpointStyle.unstated": "Nicht angegeben",
  "gatewaySetup.voice.endpointStyle.openaiCompatible": "OpenAI-kompatibel",
  "gatewaySetup.voice.endpointStyle.azureDeploymentPath": "Azure-Deployment-Pfad",
  "gatewaySetup.voice.apiVersion.azureOnly": "nur beim Azure-Deployment-Pfad",
  // #3638: manuelles Pendant der Audio-Felder oben, für die Chat-/Embedding-Gateway-Verbindung.
  "gatewaySetup.gateway.endpointStyle.label": "Gateway-Endpunkt-Stil",
  "gatewaySetup.gateway.apiVersion.label": "Gateway-API-Version",
  "gatewaySetup.gateway.endpointStyle.unstated": "Nicht angegeben",
  "gatewaySetup.gateway.endpointStyle.openaiCompatible": "OpenAI-kompatibel",
  "gatewaySetup.gateway.endpointStyle.azureDeploymentPath": "Azure-Deployment-Pfad",
  "gatewaySetup.gateway.apiVersion.azureOnly": "nur beim Azure-Deployment-Pfad",
  "gatewaySetup.voice.endpointMigrationRequired":
    "Zum Ersetzen eines gespeicherten Audio-Endpunkts sind neue Zugangsdaten, eine ausdrücklich gewählte Anbieter-Lokalität und mindestens eine zu verschiebende Deployment-Rolle erforderlich.",
  "gatewaySetup.voice.semanticTurnDetection": "Semantische Turn-Ende-Erkennung (Semantic VAD)",
  "gatewaySetup.voice.semanticTurnDetectionHint":
    "Nur aktivieren, wenn dieses Realtime-Deployment Semantic VAD ausdrücklich unterstützt. Beim Austausch des Deployments wird diese Funktion zurückgesetzt.",
  "gatewaySetup.voice.speechOutputDeployment": "Vorlesen · Speech-Output-Deployment",
  "gatewaySetup.voice.outputVoice": "Ausgabestimme",
  "gatewaySetup.voice.outputVoiceHint":
    "bei Bedarf eine vom Sprachanbieter unterstützte Stimmen-ID eingeben",
  "gatewaySetup.voice.outputVoiceRequired":
    "Beim Konfigurieren oder Austauschen eines Speech-Output-Deployments ist eine ausdrückliche Anbieter-Stimmen-ID erforderlich.",
  "gatewaySetup.voice.endpointUrl": "Audio-Endpunkt-URL",
  "gatewaySetup.voice.preserveExistingHint": "leer lassen, um den gespeicherten Wert beizubehalten",
  "gatewaySetup.voice.endpointReplacePlaceholder":
    "Mit Zugangsdaten, Lokalität und ausdrücklichen Zielrollen ersetzen",
  "gatewaySetup.voice.credential": "Audio-Zugangsdaten",
  "gatewaySetup.voice.credentialReplacePlaceholder":
    "Nur ausfüllen, um die gespeicherten Audio-Zugangsdaten zu ersetzen",
  "gatewaySetup.voice.credentialPlaceholder": "Audio-Zugangsdaten einfügen",
  "gatewaySetup.voice.authHeader": "Audio-Authentifizierungs-Header",
  "gatewaySetup.voice.authHeaderPreservePlaceholder":
    "Leer lassen, um den gespeicherten Header beizubehalten",
  "gatewaySetup.voice.timeout": "Audio-Zeitlimit (ms)",
  "gatewaySetup.voice.timeoutPreservePlaceholder":
    "Leer lassen, um das gespeicherte Zeitlimit beizubehalten",
  "gatewaySetup.voice.storedAria": "Gespeicherte Audio-Zugangsdaten",
  "gatewaySetup.voice.audioModels": "Audio-Modelle",
  "gatewaySetup.voice.updateSettings": "Audio- und Digital-Twin-Einstellungen aktualisieren",
  "gatewaySetup.voice.success.audioAndFigma":
    "Audio- und Digital-Twin-Einstellungen aktualisiert und Figma-Zugriffstoken verifiziert.",
  "gatewaySetup.voice.success.gatewayAudioAndFigma":
    "Modell-Gateway-, Audio- und Digital-Twin-Einstellungen aktualisiert und Figma-Zugriffstoken verifiziert.",
  "gatewaySetup.voice.success.audio": "Audio- und Digital-Twin-Einstellungen aktualisiert.",
  "gatewaySetup.voice.success.verifiedAudioAndFigma":
    "{verified}, Audio- und Digital-Twin-Einstellungen aktualisiert und Figma-Zugriffstoken verifiziert.{skipped}",
  "gatewaySetup.voice.success.verifiedAudio":
    "{verified} und Audio- sowie Digital-Twin-Einstellungen aktualisiert.{skipped}",
  "figmaSnapshotWindow.railLabel": "Figma-Snapshot",
  "figmaSnapshotWindow.common.cancel": "Abbrechen",
  "figmaSnapshotWindow.common.save": "Speichern",
  "figmaSnapshotWindow.common.delete": "Löschen",
  "figmaSnapshotWindow.build.cancelNote":
    "Der Abbruch beendet nur das Warten dieses Fensters — der serverseitige Build läuft im Hintergrund weiter.",
  "figmaSnapshotWindow.build.detachedNotice":
    "Dieses Fenster wartet nicht mehr. Der Server erstellt den Snapshot möglicherweise weiterhin im Hintergrund. Du kannst dieses Fenster gefahrlos schließen.",
  "figmaSnapshotWindow.build.reconnect": "Build erneut verbinden",
  "figmaSnapshotWindow.codegen.generateButton": "Code generieren",
  "figmaSnapshotWindow.codegen.generating": "Code wird generiert…",
  "figmaSnapshotWindow.codegen.proposalNote":
    "— nur ein Vorschlag, wird nie automatisch angewendet.",
  "figmaSnapshotWindow.codegen.reviewableFilePlural": "{count} überprüfbare Dateien",
  "figmaSnapshotWindow.codegen.reviewableFileSingular": "{count} überprüfbare Datei",
  "figmaSnapshotWindow.codegen.screenBreakdown":
    "{rendered} gerendert, {structural} strukturell, {unparseable} als nicht lesbar ausgelassen",
  "figmaSnapshotWindow.count.screenPlural": "{count} Bildschirme",
  "figmaSnapshotWindow.count.screenSingular": "{count} Bildschirm",
  "figmaSnapshotWindow.dashboard.currentBadge": "Aktuell",
  "figmaSnapshotWindow.dashboard.deleteConfirmQuestion": "Diesen Snapshot löschen?",
  "figmaSnapshotWindow.dashboard.deleteSnapshotAria": "Snapshot {title} löschen",
  "figmaSnapshotWindow.dashboard.eyebrow": "Snapshot-Dashboard",
  "figmaSnapshotWindow.dashboard.hideMetadataAria": "Metadaten für Snapshot {title} ausblenden",
  "figmaSnapshotWindow.dashboard.load": "Laden",
  "figmaSnapshotWindow.dashboard.loadSnapshotAria": "Snapshot {title} laden",
  "figmaSnapshotWindow.dashboard.loadingSnapshots": "Snapshots werden geladen…",
  "figmaSnapshotWindow.dashboard.metadataTitle": "Metadaten",
  "figmaSnapshotWindow.dashboard.noBoardSelectedDetail":
    "Füge einen gültigen Figma-Board-Link ein oder lade einen gespeicherten Snapshot, um den Verlauf dieses Boards zu sehen.",
  "figmaSnapshotWindow.dashboard.noBoardSelectedTitle": "Noch kein Board ausgewählt",
  "figmaSnapshotWindow.dashboard.noBoardSnapshotsDetail":
    "Erstelle den ersten Snapshot für dieses Board, damit er hier verfügbar ist.",
  "figmaSnapshotWindow.dashboard.noBoardSnapshotsTitle":
    "Für dieses Board sind keine Snapshots gespeichert",
  "figmaSnapshotWindow.dashboard.noRecentSnapshotsDetail":
    "Gespeicherte Figma-Snapshots werden hier angezeigt, sobald die erste Board-Erfassung abgeschlossen ist.",
  "figmaSnapshotWindow.dashboard.noRecentSnapshotsTitle": "Noch keine Snapshots gespeichert",
  "figmaSnapshotWindow.dashboard.noSkipped": ", keine übersprungenen Renderings",
  "figmaSnapshotWindow.dashboard.refresh": "Aktualisieren",
  "figmaSnapshotWindow.dashboard.renameInputAria": "Snapshot-Name für {title}",
  "figmaSnapshotWindow.dashboard.renameInputPlaceholder": "Snapshot-Name",
  "figmaSnapshotWindow.dashboard.renameSnapshotAria": "Snapshot {title} umbenennen",
  "figmaSnapshotWindow.dashboard.renameTitle": "Umbenennen",
  "figmaSnapshotWindow.dashboard.showMetadataAria": "Metadaten für Snapshot {title} anzeigen",
  "figmaSnapshotWindow.dashboard.skippedCount": ", {count} übersprungen",
  "figmaSnapshotWindow.dashboard.tabBoard": "Dieses Board",
  "figmaSnapshotWindow.dashboard.tabRecent": "Zuletzt verwendet",
  "figmaSnapshotWindow.dashboard.tabsAriaLabel": "Snapshot-Ansichten",
  "figmaSnapshotWindow.dashboard.title": "Gespeicherte Snapshots",
  "figmaSnapshotWindow.empty.note":
    "Der Snapshot speichert die erfassten Bildschirme und ihre Struktur als unveränderlichen Nachweis — verbinde dieses Fenster mit Quality Intelligence, um generierte Tests im Design zu verankern. Erfordert einen auf dem Server konfigurierten Figma-Zugriffstoken.",
  "figmaSnapshotWindow.empty.step1":
    "Wähle in Figma den Rahmen oder Abschnitt aus, den du erfassen möchtest.",
  "figmaSnapshotWindow.empty.step2":
    "Kopiere den Link dazu (Copy link to selection) — er enthält die node-id.",
  "figmaSnapshotWindow.empty.step3":
    "Füge ihn oben ein, bestätige den schreibgeschützten Umfang und erstelle dann den Snapshot.",
  "figmaSnapshotWindow.empty.title": "Bildschirme von einem Figma-Board erfassen",
  "figmaSnapshotWindow.error.buildTimeoutDetail":
    "Dieses Fenster wartet nicht mehr auf das Snapshot-Ergebnis. Der Server schließt den Build möglicherweise weiterhin im Hintergrund ab.",
  "figmaSnapshotWindow.error.buildTimeoutRemediation":
    "Verbinde dich erneut mit demselben Board, um weiter zu warten, oder schließe dieses Fenster und kehre später zurück.",
  "figmaSnapshotWindow.error.buildTimeoutTitle": "Figma-Snapshot läuft noch",
  "figmaSnapshotWindow.error.consentCheckboxRequired":
    "Aktiviere unten das Kontrollkästchen zur Bestätigung des schreibgeschützten Zugriffs und erstelle den Snapshot erneut.",
  "figmaSnapshotWindow.error.consentRequiredSuffix":
    "Aktiviere unten das Bestätigungs-Kontrollkästchen und erstelle den Snapshot erneut.",
  "figmaSnapshotWindow.error.egressBlocked.caRemediation":
    "Ein Fehler bei der TLS-Zertifikatsprüfung hat die Anfrage blockiert. Prüfe die CA-Bundle-Konfiguration und versuche es erneut. Es wurde kein Snapshot gespeichert.",
  "figmaSnapshotWindow.error.egressBlocked.networkRemediation":
    "Die ausgehende Netzwerkanfrage an Figma ist fehlgeschlagen. Prüfe die DNS-Auflösung und die Netzwerkverbindung und versuche es erneut. Es wurde kein Snapshot gespeichert.",
  "figmaSnapshotWindow.error.egressBlocked.proxyRemediation":
    "Prüfe den konfigurierten Proxy, die NO_PROXY-Regeln und das CA-Bundle und versuche es erneut. Es wurde kein Snapshot gespeichert.",
  "figmaSnapshotWindow.error.egressBlocked.title":
    "Figma-Snapshot durch ausgehenden Netzwerkzugriff blockiert",
  "figmaSnapshotWindow.error.generic.title": "Figma-Snapshot fehlgeschlagen",
  "figmaSnapshotWindow.error.generic.unknownDetail": "Ein unerwarteter Fehler ist aufgetreten.",
  "figmaSnapshotWindow.error.openTokenSettings": "Figma-Zugriffstoken-Einstellungen öffnen",
  "figmaSnapshotWindow.error.runIdClearedSuffix": "Die gespeicherte Run-ID wurde gelöscht.",
  "figmaSnapshotWindow.error.sourceChanged":
    "Die Figma-Datei wurde während der Erfassung geändert. Starte den Snapshot erneut oder verwende einen Link zu einer bestimmten Version.",
  "figmaSnapshotWindow.error.tokenAttention.remediation":
    "Öffne die Figma-Zugriffstoken-Einstellungen, um den schreibgeschützten Token hinzuzufügen oder zu erneuern, und versuche es dann erneut. Es wurde kein Snapshot gespeichert.",
  "figmaSnapshotWindow.error.tokenAttention.title": "Figma-Zugriffstoken erfordert Aufmerksamkeit",
  "figmaSnapshotWindow.error.upstreamUnavailable.remediation":
    "Versuche es später erneut — es wurde kein Snapshot gespeichert.",
  "figmaSnapshotWindow.error.upstreamUnavailable.title": "Figma ist derzeit nicht verfügbar",
  "figmaSnapshotWindow.fact.file": "Datei",
  "figmaSnapshotWindow.fact.integrity": "Integrität",
  "figmaSnapshotWindow.fact.nameUpdated": "Name aktualisiert",
  "figmaSnapshotWindow.fact.node": "Node",
  "figmaSnapshotWindow.fact.run": "Lauf",
  "figmaSnapshotWindow.fact.structural": "Strukturell",
  "figmaSnapshotWindow.fact.version": "Version",
  "figmaSnapshotWindow.form.boardLinkLabel": "Board-Link",
  "figmaSnapshotWindow.form.boardLinkPlaceholder": "https://www.figma.com/design/…?node-id=…",
  "figmaSnapshotWindow.form.building": "Wird erstellt…",
  "figmaSnapshotWindow.form.consentPrefix":
    "Ich bestätige, dass der konfigurierte Figma-PAT schreibgeschützt und mit minimalen Rechten ausgestattet ist (",
  "figmaSnapshotWindow.form.consentRequired": "Erforderlich vor dem ersten Snapshot eines Boards.",
  "figmaSnapshotWindow.form.consentSuffix": ").",
  "figmaSnapshotWindow.form.hint":
    "Füge einen Figma-Board-Link mit einem node-id-Parameter ein (Abschnitts- oder Rahmenanker). Der Zugriffstoken wird serverseitig aufgelöst — er erreicht diese Seite nie.",
  "figmaSnapshotWindow.form.snapshotButton": "Snapshot",
  "figmaSnapshotWindow.gallery.capturedScreenPlural":
    "{count} erfasste und strukturelle Bildschirme",
  "figmaSnapshotWindow.gallery.capturedScreenSingular":
    "{count} erfasster oder struktureller Bildschirm",
  "figmaSnapshotWindow.gallery.noScreensCaptured":
    "Aus diesem Board-Abschnitt wurden keine Bildschirme erfasst.",
  "figmaSnapshotWindow.gallery.selectedScreenPlural": "{count} ausgewählte Bildschirme",
  "figmaSnapshotWindow.gallery.selectedScreenSingular": "{count} ausgewählter Bildschirm",
  "figmaSnapshotWindow.gallery.showMore": "Weitere Bildschirme anzeigen",
  "figmaSnapshotWindow.jsonInspector.ariaLabel": "Bereichsbezogenes JSON für {name}",
  "figmaSnapshotWindow.jsonInspector.clipboardUnavailable": "Zwischenablage nicht verfügbar",
  "figmaSnapshotWindow.jsonInspector.copied": "Kopiert",
  "figmaSnapshotWindow.jsonInspector.copyFailed": "Kopieren fehlgeschlagen",
  "figmaSnapshotWindow.jsonInspector.copyJson": "JSON kopieren",
  "figmaSnapshotWindow.jsonInspector.createJsonSourceAria":
    "Eigenständige JSON-Quelle für {name} erstellen",
  "figmaSnapshotWindow.jsonInspector.dragJsonTitle": "JSON für {name} in den Arbeitsbereich ziehen",
  "figmaSnapshotWindow.jsonInspector.kicker": "Gespeichertes Screen-IR-JSON",
  "figmaSnapshotWindow.jsonInspector.relatedLinkPlural": "{count} verknüpfte Links",
  "figmaSnapshotWindow.jsonInspector.relatedLinkSingular": "{count} verknüpfter Link",
  "figmaSnapshotWindow.jsonInspector.screenJsonAriaLabel": "Screen-IR-JSON für {screenId}",
  "figmaSnapshotWindow.result.captured": "Erfasst am {date}",
  "figmaSnapshotWindow.result.resnapshotAria": "Für dieses Board erneut einen Snapshot erstellen",
  "figmaSnapshotWindow.result.resnapshotButton": "Erneut Snapshot erstellen",
  "figmaSnapshotWindow.result.scopeNote": "QI-Quellumfang: {scope}",
  "figmaSnapshotWindow.result.skippedPlural":
    "{count} Bildschirme konnten nicht gerendert werden und wurden übersprungen.",
  "figmaSnapshotWindow.result.skippedSingular":
    "{count} Bildschirm konnte nicht gerendert werden und wurde übersprungen.",
  "figmaSnapshotWindow.revoke.confirmQuestion": "Den gespeicherten Token wirklich widerrufen?",
  "figmaSnapshotWindow.revoke.confirmYes": "Ja, widerrufen",
  "figmaSnapshotWindow.revoke.trigger": "Gespeicherten Token widerrufen",
  "figmaSnapshotWindow.scopes.readScopeDescription":
    "— liest Designdateistruktur, Node-Metadaten und gerenderte Bilder",
  "figmaSnapshotWindow.scopes.summary": "Erforderliche Figma-PAT-Berechtigungen",
  "figmaSnapshotWindow.scopes.tokenSourcePrefix":
    "Der Token wird serverseitig aus dem Vault, der Keiko-Konfiguration oder der Umgebungsvariable",
  "figmaSnapshotWindow.scopes.tokenSourceSuffix":
    "gelesen. Dieses Fenster speichert oder überträgt den Token niemals.",
  "figmaSnapshotWindow.screenCard.addToWorkspace": "Zum Arbeitsbereich hinzufügen",
  "figmaSnapshotWindow.screenCard.addToWorkspaceAria":
    "Bildschirm {name} als Quality-Intelligence-Quelle zum Arbeitsbereich hinzufügen",
  "figmaSnapshotWindow.screenCard.alreadyActiveSource":
    "{name} ist bereits die aktive bereichsbezogene Quelle",
  "figmaSnapshotWindow.screenCard.ariaLabel": "Bildschirm {index}: {name}",
  "figmaSnapshotWindow.screenCard.capturedPreviewAlt": "Erfasste Vorschau für {name}",
  "figmaSnapshotWindow.screenCard.irBadge": "IR",
  "figmaSnapshotWindow.screenCard.previewAddHint":
    "Bildschirm {name} in den Arbeitsbereich ziehen oder klicken, um ihn als Quality-Intelligence-Quelle hinzuzufügen",
  "figmaSnapshotWindow.screenCard.previewAlreadyActive":
    "Die Vorschau von {name} ist bereits die aktive bereichsbezogene Quelle",
  "figmaSnapshotWindow.screenCard.sourceActive": "Quelle aktiv",
  "figmaSnapshotWindow.screenCard.structuralDataOnlyAlt": "Nur strukturelle Daten für {name}",
  "figmaSnapshotWindow.screenCard.structuralIrOnly": "Nur strukturelles IR",
  "figmaSnapshotWindow.screenCard.structuralIrOnlyWithReason": "Nur strukturelles IR ({reason})",
  "figmaSnapshotWindow.snapshot.defaultName": "Snapshot {date}",
  "figmaSnapshotWindow.status.buildingProgress":
    "Snapshot wird erstellt — Bildschirme werden von Figma abgerufen…",
  "figmaSnapshotWindow.status.codeGeneratedPlural":
    "Code generiert — {count} Dateien zur Überprüfung bereit.",
  "figmaSnapshotWindow.status.codeGeneratedSingular":
    "Code generiert — {count} Datei zur Überprüfung bereit.",
  "figmaSnapshotWindow.status.elapsedSuffix": "{elapsed} vergangen.",
  "figmaSnapshotWindow.status.largeBoardsNote":
    "Bei großen Boards kann dies mehrere Minuten dauern.",
  "figmaSnapshotWindow.status.loadingStoredSnapshot": "Gespeicherter Snapshot wird geladen…",
  "figmaSnapshotWindow.status.snapshotCompleteAnnouncement":
    "Snapshot abgeschlossen — {reductionHint}.",
  "figmaSnapshotWindow.storedSnapshot.available": "Ein gespeicherter Snapshot ist verfügbar.",
  "figmaSnapshotWindow.storedSnapshot.loadButton": "Snapshot laden",
  "figmaSnapshotWindow.storedSnapshot.loading": "Wird geladen…",
  "figmaSnapshotWindow.validation.invalidLink":
    "Das sieht nicht wie ein Figma-Board-Link aus. Verwende einen figma.com-Design-/File-Link, der einen node-id-Parameter enthält.",
  "figmaSnapshotWindow.validation.missingNodeId":
    "Füge eine node-id hinzu, indem du in Figma einen Rahmen oder Abschnitt auswählst und dessen Link kopierst (Copy link to selection).",
  "figmaSnapshotWindow.version.latest": "Neueste",
  "figmaSnapshotWindow.viewSource.ariaLabel": "Figma-Ansichtsquelle: {name}",
  "figmaSnapshotWindow.viewSource.createImageSourceAria":
    "Eigenständige Bildquelle für {name} erstellen",
  "figmaSnapshotWindow.viewSource.dragImageTitle": "Bild für {name} in den Arbeitsbereich ziehen",
  "figmaSnapshotWindow.viewSource.factCaptured": "Erfasst",
  "figmaSnapshotWindow.viewSource.factPreview": "Vorschau",
  "figmaSnapshotWindow.viewSource.factScreen": "Bildschirm",
  "figmaSnapshotWindow.viewSource.factSnapshot": "Snapshot",
  "figmaSnapshotWindow.viewSource.kicker": "QI-Ansichtsquelle",
  "figmaSnapshotWindow.viewSource.structuralIrLabel": "Strukturelles IR",
  "figmaSnapshotWindow.viewSource.structuralIrWithReason": "Strukturelles IR ({reason})",
  "figmaSnapshotWindow.viewSourceMode.ariaLabel": "Figma-Ansichtsquelle {name}",
  "figmaSnapshotWindow.viewSourceMode.badge": "QI-Quelle",
  "figmaSnapshotWindow.viewSourceMode.eyebrow": "Figma-Ansicht",
  "figmaSnapshotWindow.viewSourceMode.inspectJson": "JSON prüfen",
  "figmaSnapshotWindow.viewSourceMode.loadViewButton": "Ansicht laden",
  "figmaSnapshotWindow.viewSourceMode.loadedAnnouncement": "Figma-Ansicht geladen — {name}.",
  "figmaSnapshotWindow.viewSourceMode.loadingJson": "JSON wird geladen…",
  "figmaSnapshotWindow.viewSourceMode.loadingPreview": "Ansichtsvorschau wird geladen…",
  "figmaSnapshotWindow.viewSourceMode.loadingSelectedView": "Die ausgewählte Ansicht wird geladen…",
  "figmaSnapshotWindow.viewSourceMode.notLoaded":
    "Vorschau der ausgewählten Ansicht nicht geladen.",
  "figmaSnapshotWindow.viewSourceMode.screenNotPresent":
    "Der ausgewählte Bildschirm ist in diesem gespeicherten Snapshot nicht vorhanden.",
  // Chat context meter and grounded evidence panel: both render only in the lazily loaded chat
  // window, so their strings stay out of the first-load catalog (editor-bundle-size budget).
  "chat.context.title": "Gesprächskontext",
  "chat.context.details": "Details zur Kontextnutzung",
  "chat.context.heading": "Gesprächskontext {percent} %",
  "chat.context.label": "Gesprächskontext: ungefähr {percent} % belegt",
  "chat.context.used": "Geschätzt belegte Tokens",
  "chat.context.inputBudget": "Nutzbare Eingabe-Tokens",
  "chat.context.window": "Gesamtes Kontextfenster",
  "chat.context.outputReserve": "Für die Antwort reserviert",
  "chat.context.safetyMargin": "Sicherheitsreserve",
  "chat.context.saved": "{tokens} Tokens gespart · {count} Nachrichten zusammengefasst",
  "chat.context.saved.one": "{tokens} Tokens gespart · 1 Nachricht zusammengefasst",
  "chat.context.percent": "{percent} %",
  "chat.context.unavailable": "Kontextschätzung nicht verfügbar",
  "chat.context.estimate":
    "Schätzung für die nächste Anfrage mit dem letzten Quellenanteil. Entwurf und Anhänge kommen beim Senden hinzu.",
  "chat.context.automaticGrounded":
    "Ältere Nachrichten werden erst zusammengefasst, wenn sie neben den Quellen einer Frage nicht mehr passen, und nur für diese Frage.",
  "chat.context.segment.sourceCapacity": "Zusätzliche Quellenkapazität",
  "chat.context.segment.inputUnavailable": "Für Eingaben nicht verfügbar",
  "chat.context.declaredInputLimit": "Eingabegrenze des Modells: {tokens} Tokens.",
  "chat.context.segment.conversationFree": "Freier Gesprächsbereich",
  "chat.context.untilConversationCompaction":
    "Noch {tokens} Gesprächs-Tokens bis zur automatischen Kompaktierung.",
  "chat.context.sourcesPolicy":
    "Quellen werden je Frage innerhalb des Quellenbudgets neu geladen und nie zusammengefasst. Die Gesprächskapazität ist separat.",
  "chat.context.sourcesPolicyGrounded":
    "Quellen werden je Frage innerhalb des Quellenbudgets neu geladen und nie zusammengefasst.",
  "chat.context.automatic":
    "Automatisch ab 90 % der nutzbaren Kapazität, vor der nächsten Anfrage.",
  "chat.context.retained":
    "Manuell: ein Durchlauf; erneut verfügbar mit neuen Nachrichten und 50 % belegter Kapazität. System- und Skill-Anweisungen bleiben unverändert. Der vollständige Chat bleibt gespeichert; Zusammenfassungen können Details auslassen.",
  "chat.context.error": "Der Kontext konnte nicht aktualisiert werden.",
  "chat.context.retry": "Erneut versuchen",
  "chat.context.compact": "Kontext jetzt kompaktieren",
  "chat.context.compacting": "Kontext wird kompaktiert…",
  "chat.context.wait": "Nach Abschluss der aktuellen Antwort verfügbar.",
  "chat.context.total": "{used} von {usable} nutzbaren Eingabe-Tokens · Kontextfenster {window}",
  "chat.context.breakdown": "Aufteilung des Kontextfensters",
  "chat.context.segment.skill": "Skill-Anweisungen",
  "chat.context.segment.tools": "Werkzeugdefinitionen",
  "chat.context.connectors": "Konnektoren",
  "chat.context.connector.mcp": "MCP-Server",
  "chat.context.connector.github": "GitHub",
  "chat.context.connector.jira": "Jira Pod",
  "chat.context.connector.knowledge": "Knowledge Pods",
  "chat.context.connector.idle": "Nicht verbunden",
  "chat.context.connector.tools": "{count} Werkzeuge",
  "chat.context.connector.tools.one": "1 Werkzeug",
  "chat.context.connector.tokens": "~{tokens}",
  "chat.context.notCompacted": "Wird nicht kompaktiert",
  "chat.context.segment.system": "Systemanweisungen",
  "chat.context.segment.summary": "Zusammenfassung früherer Nachrichten",
  "chat.context.segment.messages": "Nachrichten",
  "chat.context.segment.knowledge": "Wissensquellen",
  "chat.context.segment.free": "Frei",
  "chat.context.segment.compactionBuffer": "Kompaktierungspuffer",
  "chat.context.count.messages": "{count} Nachrichten",
  "chat.context.count.messages.one": "1 Nachricht",
  "chat.context.count.summary": "{count} Nachrichten zusammengefasst",
  "chat.context.count.summary.one": "1 Nachricht zusammengefasst",
  "chat.context.count.references": "{sent} von {available} Referenzen gesendet",
  "chat.context.referencesTrimmed":
    "Nur {sent} von {available} Referenzen passten ins Kontextfenster des Modells. Verwendet wurden die relevantesten.",
  "chat.context.lastRequestMeasured":
    "Letzte Wissensanfrage: {tokens} Tokens vom Anbieter gemessen.",
  "chat.context.lastRequestMeasuredWithEstimate":
    "Letzte Wissensanfrage: {tokens} Tokens vom Anbieter gemessen; {estimated} für diese Anfrage geschätzt.",
  "chat.context.lastRequestEstimated":
    "Letzte Wissensanfrage: ungefähr {tokens} Tokens (geschätzt).",
  "chat.context.untilCompaction": "Noch {tokens} Tokens bis zur automatischen Kompaktierung.",
  "chat.context.windowAssumed":
    "Kontextfenster vorläufig angenommen, bis der Anbieter seine Größe meldet.",
  "chat.context.pending":
    "Nächste Anfrage: Verlauf von {before} auf etwa {after} Tokens reduziert.",
  "grounded.inspection.coverageGap.one":
    "Diese Antwort berücksichtigt die durchsuchbaren Dateien im verbundenen Ordner. Mindestens {count} Datei wurde nicht durchsucht (erfasste Ausschlüsse: {detail}). Diese erfassten Ausschlüsse umfassen möglicherweise nicht jede ausgeschlossene Datei.",
  "grounded.inspection.coverageGap.other":
    "Diese Antwort berücksichtigt die durchsuchbaren Dateien im verbundenen Ordner. Mindestens {count} Dateien wurden nicht durchsucht (erfasste Ausschlüsse: {detail}). Diese erfassten Ausschlüsse umfassen möglicherweise nicht jede ausgeschlossene Datei.",
  "grounded.inspection.documentHint":
    "Die Ordnersuche liest Text, Code sowie DOCX-, XLSX- und PDF-Dokumente mit Textebene. Verschlüsselte Dokumente und gescannte Seiten ohne Textebene kann sie nicht lesen. Andere Dokumentformate können über Knowledge Pods verwendet werden.",
  "grounded.inspection.audit": "Prüfnachweis der verbundenen Quellen anzeigen",
  "grounded.inspection.auditNumbered": "Prüfnachweis der verbundenen Quellen {number} anzeigen",
  "grounded.inspection.newTab": "(öffnet einen neuen Tab)",
  "grounded.inspection.aria": "Prüfung verbundener Dateien",
  "grounded.inspection.scope": "Quelle: {scope}",
  "grounded.inspection.scopeFile": "Quelle: {count} Datei in {scope}",
  "grounded.inspection.scopeFiles": "Quelle: {count} Dateien in {scope}",
  "grounded.inspection.scopeFolder": "Verbundener Ordner",
  "grounded.inspection.scopeDirectory": "Unterordner",
  "grounded.inspection.scopeFileList": "Dateien",
  "grounded.inspection.searches": "Suchvorgänge",
  "grounded.inspection.selectedReads": "Für die Antwort zusammengestellt",
  "grounded.inspection.excerptBytes": "Größe ausgewählter Auszüge",
  "grounded.inspection.input": "Modellbudget: Eingabe",
  "grounded.inspection.output": "Modellbudget: Ausgabe",
  "grounded.inspection.modelBudgetHint":
    "Dies sind Budgetzähler, begrenzt auf das geplante Modellbudget. Der Gesprächskontext zeigt die gemessene oder geschätzte vollständige Eingabe.",
  "grounded.inspection.rerank": "Neusortierungen",
  "grounded.inspection.duration": "Antwortdauer",
  "grounded.inspection.timeLimit": "Suchzeitlimit",
  "grounded.inspection.noTimeLimit": "Kein Suchzeitlimit",
  "grounded.inspection.timeHint":
    "Modellaufrufe haben eigene Wartezeiten. Stopp bricht die aktuelle Anfrage ab.",
  "grounded.inspection.readHint":
    "{max} ist das Lesebudget für diese Antwort, nicht die Anzahl der Dateien im Ordner. Rekursive Prüfung und Antwortauszüge werden getrennt gezählt.",
  "grounded.inspection.searchCount": "{used} / {max} Suchvorgänge",
  "grounded.inspection.fileCount": "{used} / {max} Dateien",
  "grounded.inspection.readHintUncapped":
    "Kein festes Dateianzahllimit. Ausgewählte Belege bleiben durch Auszugsgröße und Modellkontext begrenzt. Rekursive Prüfung und Antwortauszüge werden getrennt gezählt.",
  "grounded.inspection.resultsLimited": "Weitere passende Treffer ausgelassen",
  "grounded.inspection.scopeFileCount": "{used} / {max} Dateien je Suchbereich",
  "grounded.inspection.scopeCountHint":
    "Dies sind Summen je Suchbereich. Überlappende Suchbereiche können dieselbe Datei mehrfach zählen.",
  "grounded.inspection.tokenCount": "{used} / {max} Tokens",
  "grounded.inspection.callCount": "{used} / {max} Aufrufe",
  "grounded.inspection.recursive": "Rekursiv geprüft",
  "grounded.inspection.coverage": "Suchabdeckung",
  "grounded.inspection.complete": "Für zulässige Suchkandidaten vollständig",
  "grounded.inspection.incomplete": "Unvollständig; weitere Treffer sind möglich",
  "grounded.inspection.query": "Suchart",
  "grounded.inspection.queryNatural": "Natürliche Sprache",
  "grounded.inspection.querySymbol": "Exaktes Symbol",
  "grounded.inspection.queryFiles": "Dateimuster",
  "grounded.inspection.queryRegex": "Regulärer Ausdruck",
  "grounded.citation.evidence": "Quellenangabe",
  "grounded.citation.documentEvidence": "{format}-Dokumentquelle (extrahierter Text)",
  "grounded.citation.title": "{kind} in {path}{span}",
  "grounded.citation.lines": " in Zeilen {start}-{end}",
  "grounded.citation.extractedSpan": " im extrahierten Abschnitt {start}-{end}",
  "grounded.inspection.rankingAria": "Warum diese Dateien ausgewählt wurden",
  "grounded.inspection.rankingTitle": "Warum diese Dateien?",
  "grounded.inspection.ecosystems": "Technologien: {entries}",
  "grounded.omission.outside-scope": "außerhalb der verbundenen Quelle",
  "grounded.omission.binary": "Binaries oder Bilder",
  "grounded.omission.generated": "generiert",
  "grounded.omission.ignored": "ignoriert",
  "grounded.omission.size-exceeded": "zu groß",
  "grounded.omission.near-duplicate": "nahezu identisch",
  "grounded.omission.low-relevance": "weniger relevant",
  "grounded.omission.redacted-only": "kein verwendbarer Text nach Bereinigung",
  "grounded.omission.budget-exhausted": "Antwortkontext-Budget",
  "grounded.omission.tool-unavailable": "nicht lesbar",
  "grounded.omission.unsupported-format": "nicht unterstütztes Format",
  "grounded.omission.no-text-layer": "keine Textebene",
  "grounded.omission.malformed-document": "beschädigtes Dokument",
  "grounded.omission.encrypted-document": "geschütztes Dokument oder altes Office-Format",
  "grounded.reviewBadge": "Bitte prüfen",
  "grounded.ownAssessment.label": "Eigene Einschätzung von Keiko · nicht aus den Quellen",
  "grounded.citation.unverified": "nicht bestätigt",
  "grounded.partialCoverage": "Teilweise abgedeckt",
  "grounded.loading": "Verbundene Quellen werden durchsucht und Keiko wird gefragt…",
  "grounded.inspection.fileCountUncapped.one": "{used} Datei zusammengestellt",
  "grounded.inspection.fileCountUncapped.other": "{used} Dateien zusammengestellt",
  "grounded.inspection.notUsed.one": "Nicht als Quelle verwendet: {count} Datei{reasons}",
  "grounded.inspection.notUsed.other": "Nicht als Quelle verwendet: {count} Dateien{reasons}",
  "grounded.uncertainty.groupCount": "{count} Hinweise",
  "grounded.citation.extractedText": "Dokumentbeleg aus extrahiertem Text",
  "grounded.count.references.one": "{count} Referenz",
  "grounded.count.references.other": "{count} Referenzen",
  "grounded.count.citations.one": "{count} Quellenangabe",
  "grounded.count.citations.other": "{count} Quellenangaben",
  "grounded.count.folders.one": "{count} Ordnerquelle",
  "grounded.count.folders.other": "{count} Ordnerquellen",
  "grounded.count.pods.one": "{count} Knowledge-Pod-Quelle",
  "grounded.count.pods.other": "{count} Knowledge-Pod-Quellen",
  "grounded.activity.mode.reranked": "Neu sortiert",
  "grounded.activity.mode.sealed": "Versiegelt",
  "grounded.activity.mode.remote": "Entfernt",
  "grounded.activity.mode.federated": "Föderiert",
  "grounded.activity.mode.exact": "Exakt",
  "grounded.activity.mode.broad": "Breit",
  "grounded.activity.mode.local-only": "Nur lokal",
  "grounded.activity.mode.hybrid": "Kombiniert",
  "grounded.activity.mode.lexical": "Lexikalisch",
  "grounded.activity.mode.vector": "Vektor",
  "grounded.activity.aria": "Suchaktivität der Knowledge Pods",
  "grounded.activity.title": "Knowledge-Pod-Aktivität",
  "grounded.activity.details": "Details zur Knowledge-Pod-Aktivität",
  "grounded.activity.candidates": "Kandidaten",
  "grounded.activity.candidateCounts":
    "{dense} Vektor · {lexical} lexikalisch · {fused} zusammengeführt",
  "grounded.activity.modesReasons": "Modi: {modes} · Gründe: {reasons}",
  "grounded.activity.showAll": "Alle {count} Knowledge Pods anzeigen",
  "grounded.activity.showFewer": "Weniger Knowledge Pods anzeigen",
  "grounded.knowledge.scopeAria": "Zusammenfassung des Wissensumfangs",
  "grounded.knowledge.scopeTitle": "Wissensumfang: {scope}",
  "grounded.knowledge.mode": "Modus",
  "grounded.knowledge.pod": "Knowledge Pod",
  "grounded.knowledge.podSet": "Knowledge Pod Set",
  "grounded.knowledge.pods": "Knowledge Pods",
  "grounded.knowledge.sources": "Quellen",
  "grounded.knowledge.citations": "Quellenangaben",
  "grounded.knowledge.budget": "Kontextbudget",
  "grounded.knowledge.references": "{used} / {budget} Referenzen",
  "grounded.knowledge.hybridAria": "Zusammenfassung kombinierter Quellen",
  "grounded.knowledge.hybridTitle": "Kombiniert: {folders} + {pods}",
  "grounded.knowledge.editorUnavailable":
    "Die zitierte Quelle konnte nicht geöffnet werden. Prüfe die Quelle in ihrem Knowledge Pod und versuche es erneut.",
  "grounded.manual.name": "HTML-Handbuch",
  "grounded.manual.evidence": "HTML-Handbuchbeleg",
  "grounded.manual.checkSource": "Quelle prüfen",
  "grounded.manual.checkPage": "Seite prüfen",
  "grounded.manual.checking": "Quelle wird geprüft…",
  "grounded.manual.verified": "Quelle geprüft",
  "grounded.manual.failed": "Quellenprüfung fehlgeschlagen",
  "grounded.manual.reason.source-metadata-unavailable": "Quelle nicht verfügbar",
  "grounded.manual.reason.citation-lineage-mismatch": "Quellenangabe stimmt nicht überein",
  "grounded.manual.reason.target-outside-approved-scope": "Außerhalb des freigegebenen Umfangs",
  "grounded.manual.reason.target-unsupported": "Ziel nicht unterstützt",
  "grounded.manual.reason.target-credentialed": "Anmeldung erforderlich",
  "grounded.manual.reason.target-unavailable": "Ziel nicht verfügbar",
  "grounded.pdf.recover": "PDF wiederherstellen",
  "grounded.pdf.recoveryTitle": "PDF-Wiederherstellung öffnen",
  "grounded.pdf.unavailable": "PDF nicht verfügbar",
  "grounded.pdf.unavailableTitle": "PDF-Vorschau nicht verfügbar",
  "grounded.pdf.open": "PDF öffnen",
  "grounded.pdf.openTitle": "PDF-Vorschau öffnen",
  "grounded.activity.state.searched": "Durchsucht",
  "grounded.activity.state.skipped": "Übersprungen",
  "grounded.activity.state.degraded": "Eingeschränkt",
  "grounded.activity.state.denied": "Verweigert",
  "grounded.activity.state.unavailable": "Nicht verfügbar",
  "grounded.activity.state.not-selected": "Nicht ausgewählt",
  "grounded.activity.reason.selected-for-search": "Für die Suche ausgewählt",
  "grounded.activity.reason.searched": "Durchsucht",
  "grounded.activity.reason.not-selected": "Nicht ausgewählt",
  "grounded.activity.reason.source-skipped": "Quelle übersprungen",
  "grounded.activity.reason.scope-not-ready": "Umfang nicht bereit",
  "grounded.activity.reason.indexing-in-progress": "Wird eingelesen",
  "grounded.activity.reason.stale-capsule": "Veralteter Pod",
  "grounded.activity.reason.retrieval-failure": "Abruf fehlgeschlagen",
  "grounded.activity.reason.no-scope": "Kein Umfang",
  "grounded.activity.reason.no-vectors": "Keine Vektoren",
  "grounded.activity.reason.incompatible-embedding-identity":
    "Embedding-Modell stimmt nicht überein",
  "grounded.activity.reason.dense-scan-too-large": "Vektorsuche zu groß",
  "grounded.activity.reason.below-min-score": "Unter dem Mindestwert",
  "grounded.activity.reason.answer-grounding-rejected": "Belegprüfung abgelehnt",
  "grounded.activity.reason.no-evidence-stated": "Keine Belege angegeben",
  "grounded.activity.reason.no-evidence": "Keine Belege",
  "grounded.activity.reason.passages-shortened": "Textstellen gekürzt",
  "grounded.activity.reason.empty-query": "Leere Anfrage",
  "grounded.activity.reason.empty-answer": "Leere Antwort",
  "grounded.activity.reason.embedding-failed": "Embedding fehlgeschlagen",
  "grounded.activity.reason.embedding-unavailable": "Embedding nicht verfügbar",
  "grounded.activity.reason.reranker-unavailable": "Reranker nicht verfügbar",
  "grounded.activity.reason.reranker-invalid-response": "Ungültige Reranker-Antwort",
  "grounded.activity.reason.policy-denied": "Durch Richtlinie verweigert",
  "grounded.activity.reason.capability-missing": "Funktion fehlt",
  "grounded.activity.reason.remote-unavailable": "Gegenstelle nicht verfügbar",
  "grounded.activity.reason.pack-validation-failed": "Belegpaket ungültig",
  "grounded.activity.reason.max-sources-exceeded": "Quellenlimit überschritten",
  "grounded.title.evidence": "Evidenz",
  "grounded.title.knowledge": "Knowledge-Evidenz",
  "grounded.title.grounding": "Grounding-Evidenz",
  "grounded.citations.evidenceAria": "Evidenz-Quellenangaben",
  "grounded.citations.knowledge": "Knowledge-Quellenangaben",
  "grounded.citations.showAll": "Alle {count} Quellenangaben anzeigen",
  "grounded.citations.showFewer": "Weniger Quellenangaben anzeigen",
  "grounded.summary.connected.one":
    "{count} Quellenangabe · {read} / {max} Dateien für diese Antwort gelesen{omitted}",
  "grounded.summary.connected.other":
    "{count} Quellenangaben · {read} / {max} Dateien für diese Antwort gelesen{omitted}",
  "grounded.summary.connected.uncapped.one":
    "{count} Quellenangabe · {read} für diese Antwort{omitted}",
  "grounded.summary.connected.uncapped.other":
    "{count} Quellenangaben · {read} für diese Antwort{omitted}",
  "grounded.summary.notUsed": " · {count} nicht verwendet",
  "grounded.summary.knowledge.one": "{count} Quellenangabe · {used} / {budget} Referenzen",
  "grounded.summary.knowledge.other": "{count} Quellenangaben · {used} / {budget} Referenzen",
  "grounded.summary.hybrid.file.one": "{count} Datei-Quellenangabe",
  "grounded.summary.hybrid.file.other": "{count} Datei-Quellenangaben",
  "grounded.summary.hybrid.knowledge.one": "{count} Knowledge-Quellenangabe",
  "grounded.summary.hybrid.knowledge.other": "{count} Knowledge-Quellenangaben",
  "grounded.warning.noEvidence":
    "Es wurde keine stützende Evidenz gefunden — diese Antwort ist nicht belegt.",
  "grounded.search.empty": "Keine passenden Belege für diese Suche gefunden.",
  "grounded.search.emptyCoverage":
    "{scanned} / {eligible} zulässige Dateien durchsucht. Überlappende Suchbereiche können dieselbe Datei mehrfach zählen.",
  "grounded.keywordOnly.title": "Nur nach Stichwörtern gesucht",
  "grounded.keywordOnly.body":
    "Das Suchmodell hat für {pods} nicht geantwortet. Anders formulierte Textstellen können fehlen.",
  "grounded.keywordOnly.action": "Suchmodell prüfen",
  "grounded.warning.rerankerUnavailable":
    "Ranking: Reranker nicht verfügbar — es wird die zusammengeführte Suchreihenfolge angezeigt.",
  "grounded.count.unsupportedCitation.one": "{count} nicht belegte Quellenangabe",
  "grounded.count.unsupportedCitation.other": "{count} nicht belegte Quellenangaben",
  "grounded.count.unsupportedClaim.one": "{count} nicht gestützte Aussage",
  "grounded.count.unsupportedClaim.other": "{count} nicht gestützte Aussagen",
  "grounded.detail.unsupportedCitation":
    "die Antwort verweist auf Quellen, die nicht in der abgerufenen Evidenz enthalten waren.",
  "grounded.detail.unsupportedClaim":
    "die Antwort behauptet etwas, das die zitierte Quelle nicht stützt.",
  "grounded.detail.uncitedAnswer":
    "Diese Antwort enthält Aussagen ohne Quellenangabe, die sich keiner Quelle zuordnen lassen.",
  "grounded.detail.entailmentUnavailable":
    "Die Quellenbelege konnten für einen Teil dieser Antwort nicht geprüft werden.",
  "grounded.detail.incomplete":
    "Die Antwort wurde vor dem Ende abgebrochen und ist möglicherweise unvollständig.",
  "grounded.detail.noEvidence": "Für diesen Teil der Antwort liegen keine passenden Belege vor.",
  "grounded.detail.morePassages":
    "Keiko hat die Dokumente erneut durchsucht und weitere Textstellen gefunden.",
  "grounded.detail.searchFailed": "Keiko konnte die Dokumente nicht erneut durchsuchen.",
  "grounded.detail.earlierResults":
    "Keiko konnte die Dokumente nicht erneut durchsuchen. Die Antwort stützt sich auf die bisherigen Ergebnisse.",
  "grounded.detail.passagesShortened":
    "Einige Textstellen waren gekürzt. Öffne das Dokument, um den vollständigen Text zu lesen.",
  "grounded.detail.staleEvidence":
    "Ein Teil der Belege ist möglicherweise veraltet. Prüfe diese Angaben anhand der aktuellen Quelle.",
  "grounded.detail.scopeIncomplete":
    "Die ausgewählten Belege sind unvollständig. Ein Teil der Quellen oder passenden Textstellen konnte nicht aufgenommen werden. Die Antwort kann Details auslassen.",
  "grounded.detail.scopeMatchesOmitted":
    "Alle zugelassenen Dateien je Suchbereich wurden durchsucht. Weitere passende Treffer wurden nicht in die Antwortbelege aufgenommen.",
  "grounded.detail.scopeReadError":
    "Beim Durchsuchen oder Lesen verbundener Quellen trat ein Fehler auf. Die Antwort kann Details aus diesen Quellen auslassen.",
  "grounded.detail.budgetClipped":
    "Ein festgelegtes Limit hat die berücksichtigten Informationen begrenzt. Ein Teil der Quellen oder Antwortdetails kann fehlen.",
  "grounded.detail.toolUnavailable":
    "Ein benötigtes Werkzeug war nicht verfügbar. Die zugehörige Prüfung oder Quellensuche konnte nicht abgeschlossen werden.",
  "grounded.detail.lowConfidence":
    "Die verfügbaren Belege reichen nicht aus, um diesen Teil der Antwort zuverlässig zu bestätigen.",
  "grounded.uncertainty.original": "Technische Originaldetails",
  "grounded.uncertainty.summary": "Unsicherheit ({count}) — {kinds}",
  "grounded.uncertainty.kind.noEvidence": "keine Evidenz",
  "grounded.uncertainty.kind.passagesShortened": "gekürzte Textstellen",
  "grounded.uncertainty.kind.staleEvidence": "veraltete Evidenz",
  "grounded.uncertainty.kind.scopeIncomplete": "Umfang unvollständig",
  "grounded.uncertainty.kind.budgetClipped": "Budget gekürzt",
  "grounded.uncertainty.kind.toolUnavailable": "Werkzeug nicht verfügbar",
  "grounded.uncertainty.kind.lowConfidence": "geringe Sicherheit",
  "grounded.uncertainty.kind.unsupportedCitation": "nicht belegte Quellenangabe",
  "grounded.uncertainty.kind.uncitedAnswer": "Antwort ohne Quellenangabe",
  "grounded.uncertainty.kind.incompleteAnswer": "unvollständige Antwort",
  "grounded.uncertainty.kind.unsupportedClaim": "nicht gestützte Aussage",
  "grounded.uncertainty.kind.entailmentUnavailable": "Belegprüfung nicht verfügbar",
  "relationships.tracking.label": "Tracking",
  "relationships.tracking.evicted.long":
    "Tracking-Limit erreicht — es wird nur der letzte bekannte Lifecycle-Zustand angezeigt.",
  "relationships.tracking.evicted.short": "Tracking-Limit erreicht",
  "relationships.tracking.evicted.parenthetical":
    "(Tracking-Limit erreicht — nur letzter bekannter Lifecycle wird angezeigt)",
  "relationships.tracking.evicted.title":
    "Live-Aktivitäts-Tracking hat für diese Beziehung sein Limit erreicht — es wird nur der letzte bekannte Lifecycle-Zustand angezeigt.",
  "chat.history.action.rename": "{title} umbenennen",
  "chat.history.action.delete": "{title} löschen",
  "chat.history.action.deletePermanent": "{title} endgültig löschen",
  "chat.history.action.save": "{title} speichern",
  "chat.history.action.cancel": "{title} abbrechen",
  "chat.history.action.restore": "{title} wiederherstellen",
  "chat.history.action.renameLabel": "Umbenennen",
  "chat.history.action.restoreLabel": "Wiederherstellen",
  "chat.history.selection.all": "Alle auswählen",
  "chat.history.selection.allDisplayed": "Alle angezeigten Chats auswählen",
  "chat.history.selection.chat": "{title} auswählen",
  "chat.history.selection.delete": "Auswahl löschen ({count})",
  "chat.history.selection.deleting": "Wird gelöscht…",
  "chat.history.selection.permanent":
    "Löscht den Chat und seine gespeicherten Nachrichten endgültig.",
  "chat.history.selection.recoverable":
    "Verschiebt den Chat nach Gelöscht. Dort kannst du ihn wiederherstellen, bis du ihn endgültig löschst.",
  "chat.history.moveFailed": "Verschieben nach Gelöscht fehlgeschlagen: {detail}",
  "chat.history.confirm.title": "Endgültig löschen?",
  "chat.history.confirm.bodyOne":
    "Der Chat \u201E{title}\u201C und seine gespeicherten Nachrichten werden endgültig gelöscht. Das lässt sich nicht rückgängig machen.",
  "chat.history.confirm.bodyMany":
    "{count} Chats und ihre gespeicherten Nachrichten werden endgültig gelöscht. Das lässt sich nicht rückgängig machen.",
  "chat.history.confirm.confirm": "Endgültig löschen",
  "chat.history.sources.one": "{count} Quelle",
  "chat.history.sources.other": "{count} Quellen",
  "chat.history.tab.active": "Aktiv",
  "chat.history.tab.deleted": "Gelöscht",
  "chat.role.user": "Du",
  "chat.keikoLogo": "Keiko-Logo",
  "chat.keikoResponding": "Keiko antwortet",
  "chat.answer.startCodingTask": "Coding-Aufgabe aus dieser Antwort starten",
  "chat.regenerate.cancelled": "Regenerierung abgebrochen",
  "chat.regenerate.running": "Antwort wird neu generiert",
  "chat.regenerate.cancel": "Regenerierung abbrechen",
  "chat.regenerate.action": "Antwort neu generieren",
  "chat.regenerate.imageNote":
    "Für eine neue Antwort braucht Keiko die ursprünglichen Bilder. Falls sie abgelaufen sind, hänge sie an eine neue Frage an.",
  "chat.regenerate.cancelShort": "Abbrechen",
  "chat.regenerate.short": "Neu generieren",
  "chat.repository.openInEditor": "{path}{range} im Editor öffnen",
  "chat.repository.line": " in Zeile {start}",
  "chat.repository.lines": " in Zeilen {start}-{end}",
  "chat.repository.opening": "{path} wird geöffnet…",
  "chat.repository.opened": "{path} im Editor geöffnet.",
  "chat.repository.connectFirst": "Verbinde ein Files-Fenster, um Repository-Quellen zu öffnen.",
  "chat.repository.sourceMismatch": "Diese Repository-Quelle passt zu keiner verbundenen Quelle.",
  "chat.repository.chooseSource": "Wähle eine Repository-Quelle.",
  "chat.repository.selectFirst": "Wähle zuerst eine Repository-Datei aus.",
  "chat.repository.limit": "Diese Files-Quelle verweist bereits auf {count} Dateien.",
  "chat.repository.root": "Repository-Wurzel",
  "chat.repository.role.source": "Quelle",
  "chat.repository.role.test": "Test",
  "chat.repository.role.config": "Konfiguration",
  "chat.repository.role.docs": "Dokumentation",
  "chat.repository.role.generated": "Generiert",
  "chat.repository.role.asset": "Asset",
  "chat.repository.fileStatus.added": "Hinzugefügte Datei",
  "chat.repository.fileStatus.modified": "Geänderte Datei",
  "chat.repository.fileStatus.deleted": "Gelöschte Datei",
  "chat.repository.fileStatus.renamed": "Umbenannte Datei",
  "chat.repository.role.file": "Datei",
  "chat.repository.match.exact": "Exakter Treffer",
  "chat.repository.match.strong": "Starker Treffer",
  "chat.repository.match.path": "Pfadtreffer",
  "chat.repository.match.weak": "Schwacher Treffer",
  "chat.repository.error.reference": "Repository-Datei konnte nicht referenziert werden.",
  "chat.repository.searchIdle": "Tippe nach @, um verbundene Repository-Dateien zu suchen.",
  "chat.repository.searching": "Repository-Dateien werden gesucht…",
  "chat.repository.noMatches": "Keine passenden Repository-Dateien.",
  "chat.repository.found": "Gefundene Dateien: {count}.",
  "chat.repository.foundTruncated":
    "{count} Dateien gefunden; verfeinere die Suche, das Suchlimit wurde erreicht.",
  "chat.repository.searchFailed": "Repository-Suche fehlgeschlagen.",
  "chat.repository.title": "Repository-Datei",
  "chat.repository.connectedSource": "Verbundene Quelle",
  "chat.repository.closePicker": "Repository-Dateiauswahl schließen",
  "chat.repository.source": "Repository-Quelle",
  "chat.repository.selectSource": "Quelle auswählen: {label}",
  "chat.repository.connectedRepositories": "Verbundene Repositorys",
  "chat.repository.results": "Repository-Dateiergebnisse",
  "chat.repository.reference": "{path} referenzieren",
  "chat.repository.nestedRepo": "Verschachteltes Repository",
  "chat.repository.nestedRoot": "verschachtelte Repository-Wurzel",
  "chat.repository.references": "Referenzierte Repository-Dateien",
  "chat.repository.unverified": "Nicht verifiziert",
  "chat.repository.notVerified": "Referenz noch nicht verifiziert",
  "chat.repository.removeReference": "Repository-Referenz {path} entfernen",
  "chat.questionMap.label": "Fragen im Chatverlauf",
  "chat.questionMap.jump": "{preview} {time}: Zu Frage {index} springen",
  "chat.questionMap.jumpUnnumbered": "{preview} {time}: Zu dieser Frage springen",
  "chat.answer.expand": "Antwort ausklappen",
  "chat.answer.collapse": "Antwort einklappen",
  "chat.messageLabel": "Chatnachricht",
  "chat.conversation": "Konversation",
  "chat.conversationReady": "Konversation bereit",
  "chat.empty.headline": "Wie kann ich dir heute helfen?",
  "chat.empty.noChat.title": "Chat auswählen oder starten",
  "chat.empty.noChat.hint":
    "Wähle eine Konversation aus der Projekt-Seitenleiste oder erstelle eine neue.",
  "chat.composer.placeholder": "Frag Keiko…",
  "chat.composer.code": "Codeeingabe",
  "chat.composer.plainText": "Klartext",
  "chat.composer.codeLanguage": "Codesprache",
  "chat.composer.continueText": "Darunter weiterschreiben ↵",
  "chat.composer.codeLoading": "Syntaxhervorhebung wird geladen…",
  "chat.composer.codeUnavailable":
    "Syntaxhervorhebung nicht verfügbar. Du kannst hier weiterschreiben.",
  "chat.composer.inputLimit":
    "Die Nachricht ist zu lang. Kürze sie, bevor du weiteren Inhalt einfügst.",
  "chat.composer.markdownHint": "Markdown · ``` + Umschalt+Enter für Code · Enter zum Senden",
  "markdownEditor.toolbar": "Formatierung",
  "markdownEditor.blockStyle": "Absatzformat",
  "markdownEditor.block.paragraph": "Text",
  "markdownEditor.block.heading-1": "Überschrift 1",
  "markdownEditor.block.heading-2": "Überschrift 2",
  "markdownEditor.block.heading-3": "Überschrift 3",
  "markdownEditor.block.other": "Anderer Block",
  "markdownEditor.mark.strong": "Fett ({shortcut})",
  "markdownEditor.mark.em": "Kursiv ({shortcut})",
  "markdownEditor.mark.code": "Inline-Code ({shortcut})",
  "markdownEditor.wrap.bullet_list": "Aufzählung",
  "markdownEditor.wrap.ordered_list": "Nummerierte Liste",
  "markdownEditor.wrap.blockquote": "Zitat",
  "markdownEditor.codeBlock": "Codeblock",
  "markdownEditor.undo": "Rückgängig ({shortcut})",
  "markdownEditor.redo": "Wiederholen ({shortcut})",
  "markdownEditor.view": "Ansicht",
  "markdownEditor.view.rich": "Formatiert",
  "markdownEditor.view.source": "Markdown",
  "markdownEditor.view.split": "Geteilt",
  "markdownEditor.preview": "Vorschau",
  "markdownEditor.sourceOnly":
    "Diese Datei nutzt Markdown, das die formatierte Ansicht verändern würde (etwa Tabellen oder HTML). Sie wird deshalb als Markdown bearbeitet.",
  "markdownEditor.frontMatter": "Metadaten (YAML)",
  "markdownEditor.lines": "{count} Zeilen",
  "markdownEditor.characters": "{count} Zeichen",
  "markdownEditor.limit": "Der Text ist zu lang. Kürze ihn, bevor du mehr hinzufügst.",
  "chat.model.menuTitle": "Modelle",
  "chat.model.search": "Modelle suchen...",
  "chat.model.searchEmpty": "Keine passenden Modelle.",
  "chat.model.loading": "Modelle werden geladen…",
  "chat.model.unavailable": "Modellliste nicht verfügbar",
  "chat.model.noEligible": "Kein dialogfähiges Modell",
  "chat.model.change": "Modell wechseln",
  "chat.model.selected": "Chat-Modell: {model}",
  "chat.model.checking": "{model} wird geprüft…",
  "chat.model.notReady":
    "{model} ist nicht bereit. Wähle ein anderes Modell oder prüfe es unter Einstellungen > Modelle.",
  "chat.noModelAlert":
    "Derzeit ist kein dialogfähiges Modell verfügbar. Prüfe den Gateway- und Modellstatus in den Einstellungen.",
  "chat.noModelActivated":
    "Es ist noch kein Modell bereit. Öffne Einstellungen > Modelle und aktiviere ein Modell, dann kannst du chatten.",
  "chat.setupHint.choose-model.title": "Richte ein Modell ein, um zu chatten",
  "chat.setupHint.choose-model.body":
    "Keiko braucht ein Modell aus deinem Gateway, bevor du chatten kannst.",
  "chat.setupHint.choose-model.bodyWithPath":
    "Keiko braucht ein Modell aus deinem Gateway, bevor du chatten kannst. Füge eins unter Einstellungen > Modelle hinzu.",
  "chat.setupHint.activate-model.title": "Aktiviere ein Modell, um zu chatten",
  "chat.setupHint.activate-model.body": "Deine Modelle sind eingerichtet.",
  "chat.setupHint.memory-refused.title": "Gespeicherte Modelleinstellungen nicht verwendet",
  "chat.setupHint.memory-refused.body":
    "Keiko kann die gespeicherte Datei nicht verwenden, denn sie gehört nicht deinem Konto, andere können sie ändern oder Keiko kann sie nicht öffnen. Das kann passieren, wenn Keiko als Administrator gestartet wurde. Keiko hat sie nicht verändert. Aktiviere ein Modell neu. Keiko behält die alte Datei neben der neuen.",
  "chat.setupHint.action.choose-model": "Modell einrichten",
  "chat.setupHint.action.activate-model": "Modell aktivieren",
  "chat.loadingGateway": "Verbindung zum Gateway wird hergestellt…",
  "chat.send.hint": "Gib eine Nachricht ein, um sie zu senden",
  "chat.send.label": "Nachricht senden",
  "chat.send.noModel": "Kein Modell verfügbar",
  "chat.send.connecting": "Gateway wird verbunden",
  "chat.send.cancel": "Antwort abbrechen",
  "chat.send.running": "Senden ist nicht möglich, solange eine Antwort läuft",
  "chat.send.runningHint":
    "Deine nächste Nachricht kann gesendet werden, sobald diese Antwort fertig ist – oder brich die Antwort zuerst ab.",
  "chat.send.statusQueued": "Nachricht wird gesendet…",
  "chat.send.statusContacting": "Antwort wird vorbereitet…",
  "chat.send.statusWaitingForConnection": "Wartet auf eine Verbindung zu Keiko…",
  "chat.send.statusAwaitingDecision": "Deine Entscheidung steht aus",
  "chat.send.statusStreaming": "Antwort wird empfangen…",
  "chat.send.statusCancelled": "Antwort abgebrochen.",
  "chat.voice.pendingTurn":
    "Dein gesprochener Beitrag wartet noch auf eine bestätigte Antwort. Versuche ihn erneut, bevor du eine weitere Nachricht sendest.",
  "chat.voice.retryPendingTurn": "Gesprochenen Beitrag erneut versuchen",
  "chat.voice.discardPendingTurn": "Gesprochenen Beitrag verwerfen",
  "chat.voice.batchRetry": "Erneut versuchen",
  "chat.voice.batchUseText": "Mit diesem Text fortfahren",
  "chat.voice.batchFinish": "Sprechen beenden",
  "chat.voice.batchMode":
    "Digital Twin: Sprich, um Keiko zu unterbrechen, oder nutze die Taste Unterbrechen.",
  "chat.error.modelCheckCooldown":
    "Das gewählte Modell hat vor einem Moment nicht geantwortet. Warte kurz und versuche es erneut, oder wähle ein anderes Modell.",
  "chat.error.modelChecking":
    "Das gewählte Modell wird noch geprüft. Warte, bis es antwortet, und sende dann erneut.",
  "chat.error.modelNotReady":
    "Das gewählte Modell hat seine Prüfung nicht bestanden, deshalb wurde nichts gesendet. Wähle ein anderes Modell oder prüfe es unter Einstellungen > Modelle und versuche es erneut.",
  "chat.error.send": "Nachricht konnte nicht gesendet werden.",
  "chat.error.scopeUpdate": "Wissensbereich konnte nicht aktualisiert werden.",
  "chat.error.memoryUpdate": "Speicher konnte nicht aktualisiert werden.",
  "chat.grounding.label": "Wissensquellen",
  "chat.grounding.mode": "Grounding-Modus",
  "chat.grounding.strategy": "Strategie",
  "chat.grounding.jiraOnly": "Nur Jira Pod",
  "chat.grounding.modelOnly": "Nur Modell",
  "chat.grounding.liveFiles": "Live-Dateikontext",
  "chat.grounding.liveFilesUnavailableHint":
    "Verbinde ein Files-Fenster mit diesem Chat, um Antworten in deinem Repository zu verankern.",
  "chat.grounding.liveFilesMultipleSourcesHint":
    "Die verbundenen Quellen werden bereits zusammen genutzt.",
  "chat.grounding.multiple": "Mehrere Quellen",
  "chat.grounding.disconnectConfirm":
    "Dadurch werden {count} Grounding-{sourceLabel} getrennt. Fortfahren?",
  "chat.grounding.sourceSingular": "Quelle",
  "chat.grounding.sourcePlural": "Quellen",
  "chat.grounding.capsule": "Knowledge Pod: {name}",
  "chat.grounding.capsuleSet": "Knowledge Pod Set: {name}",
  "chat.grounding.unavailable": "{label} (nicht verfügbar)",
  "chat.grounding.catalogLoading": "Verfügbare Knowledge Pods werden aktualisiert…",
  "chat.grounding.catalogEmpty": "Keine bereiten Knowledge Pods oder Pod Sets sind verfügbar.",
  "chat.grounding.catalogRetry": "Erneut versuchen",
  "chat.grounding.withState": "{label} ({state})",
  "chat.grounding.state.draft": "Entwurf",
  "chat.grounding.state.indexing": "wird eingelesen",
  "chat.grounding.state.interrupted": "unterbrochen",
  "chat.grounding.state.paused": "angehalten",
  "chat.grounding.state.stale": "neu einlesen nötig",
  "chat.grounding.state.deleting": "wird gelöscht",
  "chat.grounding.state.error": "fehlgeschlagen",
  "chat.memory.panel": "Konversationsspeicher",
  "chat.memory.enableForChat": "MemoriaViva für diesen Chat aktivieren",
  "chat.memory.disableForChat": "MemoriaViva für diesen Chat deaktivieren",
  "chat.memory.included": "{count} Erinnerungen einbezogen",
  "chat.memory.noneIncluded": "Keine Erinnerungen einbezogen",
  "chat.memory.profileIncluded": "Profilfakten im Kontext ({count})",
  "chat.memory.retrievedAndProfile":
    "Zur Frage abgerufene Erinnerungen ({retrieved}) · Profilfakten im Kontext ({profile})",
  "chat.memory.disclosurePending": "MemoriaViva-Hinweis erscheint nach der nächsten Antwort.",
  "chat.memory.usedTokens": "{used} von {tokens} MemoriaViva-Token verwendet.",
  "chat.memory.retrievalTokens":
    "Für den Abruf zur Frage wurden {used} von {tokens} Token verwendet.",
  "chat.memory.disabledLast": "MemoriaViva war für die letzte Anfrage deaktiviert.",
  "chat.memory.retrievedHeading": "Für diese Frage abgerufene Erinnerungen",
  "chat.memory.commonTopic":
    "Diese Wörter kommen zu häufig vor, um die Suche einzugrenzen. Ergänze ein konkretes Detail.",
  "chat.memory.missingTopic":
    "Nenne ein Thema, ein Projekt oder eine Person, um eine Erinnerung zu finden.",
  "chat.memory.noneRetrieved": "Für diese Frage wurden keine Erinnerungen abgerufen.",
  "chat.memory.profileHeading": "Persönliches Profil",
  "chat.memory.profileDescription":
    "Keiko hat diese Profilfakten als Hintergrund für die Antwort ausgewählt.",
  "chat.memory.profileTokens": "Verwendete Profil-Token ({tokens})",
  "chat.memory.profileDropped":
    "Geprüfte Profilfakten, die wegen der Begrenzung entfallen ({count})",
  "chat.memory.profileRetrieved":
    "Vollständig in den Abrufkontext übernommene Profilfakten ({count})",
  "chat.memory.belowRelevance": "Erinnerungen unter der Relevanzschwelle ({count})",
  "chat.memory.provenance": "Herkunft für {id}",
  "chat.memory.source": "Quelle",
  "chat.memory.sensitivity": "Sensitivität",
  "chat.memory.status": "Status",
  "chat.memory.confidence": "Konfidenz",
  "chat.memory.captured": "Erfasst",
  "chat.memory.notUsed": "Keiko nutzt das nicht.",
  "chat.memory.updateDetected": "MemoriaViva-Aktualisierung erkannt",
  "chat.memory.suggestedUpdate": "Vorgeschlagene Aktualisierung: {body}",
  "chat.memory.suggestedUpdateFallback": "Vorgeschlagene Aktualisierung.",
  "chat.memory.forgetDetected": "MemoriaViva-Vergessen erkannt",
  "chat.memory.confirmationRequired": "Bestätigung erforderlich",
  "chat.memory.forgetMatched": "Erinnerung {id} für eine Vergessen-Aktion gefunden.",
  "chat.memory.forget": "Vergessen",
  "chat.memory.reviewForget": "Vergessen prüfen",
  "chat.memory.forgetPermanently": "Dauerhaft vergessen",
  "chat.memory.forgetCompleted": "MemoriaViva-Vergessen abgeschlossen.",
  "chat.memory.forgetError": "Erinnerung konnte nicht vergessen werden.",
  "chat.memory.rememberedStatement": "Gemerkt.",
  "chat.memory.forgottenStatement": "Vergessen.",
  "chat.memory.refusal.whichMemory": "Welche Erinnerung meinst du?",
  "chat.memory.refusal.forgetFailed":
    "Das konnte ich nicht vergessen. Bitte versuch es noch einmal.",
  "chat.memory.refusal.forgotten":
    "Du wolltest, dass ich das nicht behalte, deshalb habe ich es nicht gespeichert.",
  "chat.memory.refusal.secret":
    "Passwörter, Schlüssel und andere Zugangsdaten speichere ich nicht.",
  "chat.memory.refusal.sensitive": "Das habe ich nicht gespeichert, weil es sensibel ist.",
  "chat.memory.refusal.notSaved": "Das habe ich nicht gespeichert.",
  "chat.memory.actionNotCreated": "MemoriaViva-Aktion nicht erstellt",
  "memoria.actions.deleteLabel": "Diese Erinnerung löschen",
  "memoria.enablement.label": "Gedächtnis erlauben",
  "memoria.enablement.operatorOff": "Dein Betreiber hat das Gedächtnis ausgeschaltet.",
  "memoria.enablement.operatorInvalid": "Das Gedächtnis ist wegen einer Betreibereinstellung aus.",
  "memoria.enablement.personUnreadable":
    "Deine Einstellung konnte nicht gelesen werden. Das Gedächtnis ist aus.",
  "memoria.enablement.off":
    "Das Gedächtnis ist aus und lässt sich in dieser Version nicht einschalten.",
  "memoria.enablement.retry": "Gedächtniseinstellung neu laden",
  "memoria.enablement.runningTasks":
    "Gilt ab der nächsten Nachricht. Eine Coding-Aufgabe, die schon läuft, behält bis zum Ende ihres Laufs, was sie bereits erhalten hat.",
  "memoria.learned.title": "Woher Keiko das weiß",
  "memoria.learned.chat": "Im Chat gelernt am {date}",
  "memoria.learned.workflow": "In einem Workflow-Lauf gelernt am {date}",
  "memoria.learned.other": "Gelernt am {date}",
  "memoria.learned.unknownDate": "Vor einiger Zeit gelernt",
  "memoria.evidence.show": "Zeig, was du gesagt hast",
  "memoria.evidence.hide": "Ausblenden, was du gesagt hast",
  "memoria.evidence.showEntry": "Zeig, was du gesagt hast: {preview}",
  "memoria.evidence.hideEntry": "Ausblenden, was du gesagt hast: {preview}",
  "memoria.detailTitle": "Erinnerung",
  "memoria.unusedNote":
    "Keiko nutzt das nicht. Lösche es, oder sag Keiko noch einmal Bescheid, damit es behalten wird.",
  "memoria.deleteEntry": "Löschen: {preview}",
  "memoria.error.delete": "Dieser Eintrag konnte nicht gelöscht werden. Versuche es noch einmal.",
  "memoria.error.lineageLimit":
    "Diese Erinnerung hat zu viele frühere Werte, um sie in einem Schritt zu löschen.",
  "memoria.error.changed": "Dieser Eintrag wurde woanders geändert. Er wurde neu geladen.",
  "memoria.error.unavailable":
    "Das Gedächtnis ist gerade nicht verfügbar. Die Statusleiste zeigt, warum.",
  "memoria.error.generic": "Etwas ist schiefgegangen. Versuche es noch einmal.",
  "memoria.more": "Mehr anzeigen",
  "memoria.memoriesShown": "{shown} von {total} angezeigt",
  "memoria.surface.plain": "Chat",
  "memoria.surface.knowledge-pod": "Knowledge Pod",
  "memoria.surface.connected-folder": "Verbundener Ordner",
  "memoria.surface.hybrid": "Kombinierte Quellen",
  "memoria.surface.tool": "Chat mit Werkzeugen",
  "memoria.surface.attachment": "Chat mit Anhang",
  "memoria.surface.voice": "Spracheingabe",
  "memoria.surface.coding": "Coding Workbench",
  "memoria.surface.editor-context": "Editor",
  "memoria.surface.git-description": "Git-Änderungsbeschreibung",
  "memoria.surface.workflow": "Workflow",
  "memoria.scope.user": "Privat",
  "memoria.scope.project": "Projekt",
  "memoria.scope.workspace": "Arbeitsbereich",
  "memoria.scope.workflow": "Workflow",
  "memoria.scope.global": "Global",
  "memoria.surface.unrecorded": "Quelle nicht aufgezeichnet",
  "memoria.replacedNote": "Dieser Wert wurde ersetzt.",
  "memoria.earlier.title": "Frühere Einträge",
  "memoria.earlierNote": "Keiko nutzt das nicht mehr. Du kannst es löschen.",
  "memoria.back": "Zurück",
  "memoria.backToMemoria": "Zurück zu MemoriaViva",
  "memoria.pinned": "Angeheftet",
  "memoria.loadingMemory": "Erinnerung wird geladen…",
  "memoria.retry": "Erneut versuchen",
  "memoria.removedTitle": "Erinnerung entfernt",
  "memoria.removedBody":
    "Die Erinnerung ist gelöscht. Kein neuer Chat und keine neue Aufgabe nutzt sie.",
  "memory.liveCodingSessionKeeps":
    "Eine laufende Coding-Aufgabe hat diese Erinnerung schon erhalten. Sie kann den Text bis zum Laufende ans Modell senden. Du kannst sie in ihrer Workbench anhalten.",
  "memory.liveCodingSessionKeepsMany":
    "Eine laufende Coding-Aufgabe hat einige dieser Erinnerungen schon erhalten. Sie kann den Text bis zum Laufende ans Modell senden. Du kannst sie in ihrer Workbench anhalten.",
  "memory.liveCodingSessionMayKeep":
    "Falls eine laufende Coding-Aufgabe diese Erinnerung schon erhalten hat, kann sie den Text bis zum Laufende ans Modell senden. Du kannst sie in ihrer Workbench anhalten.",
  "memory.liveCodingSessionMayKeepMany":
    "Falls eine laufende Coding-Aufgabe einige dieser Erinnerungen schon erhalten hat, kann sie den Text bis zum Laufende ans Modell senden. Du kannst sie in ihrer Workbench anhalten.",
  "memoria.notFoundTitle": "Erinnerung nicht gefunden",
  "memoria.notFoundBody":
    "Diese Erinnerung wurde möglicherweise gelöscht. Öffne stattdessen eine Erinnerung aus der Liste.",
  "memoria.articleLabel": "Erinnerungsdatensatz: {preview}",
  "memoria.content": "Inhalt",
  "memoria.actions": "Aktionen",
  "memoria.memoryBody": "Erinnerungstext",
  "memoria.id": "ID",
  "memoria.source.explicit": "Du hast Keiko gebeten, es zu merken",
  "memoria.source.correction": "Deine Korrektur",
  "memoria.source.workflow": "Ein Workflow-Ergebnis",
  "memoria.source.consolidation": "Von Keiko zusammengeführt",
  "memoria.source.learned": "Aus deinem Chat gelernt",
  "memoria.source.keiko": "Keiko",
  "memoria.cancel": "Abbrechen",
  "memoria.profileTitle": "Das weiß Keiko über dich",
  "memoria.profileChatBudget": "Ein Chat kann weniger dieser Erinnerungen verwenden.",
  "memoria.notUsed": "Nicht verwendet",
  "memoria.deleteAll": "Alles löschen",
  "memoria.confirmDeleteAll": "Alle privaten Erinnerungen und ungenutzten Vorschläge löschen?",
  "memoria.clearEntryCount":
    "{count} Einträge werden gelöscht, einschließlich angehefteter und früherer Einträge.",
  "memoria.clearOneEntry": "1 Eintrag wird gelöscht.",
  "memoria.clearRunningTasks":
    "Eine Coding-Aufgabe, die schon läuft, behält bis zum Ende ihres Laufs, was sie bereits erhalten hat.",
  "memoria.nothingToDelete": "Es gibt keine Erinnerungen oder ungenutzten Vorschläge zum Löschen.",
  "memoria.deletedAll": "Die Erinnerungen und ungenutzten Vorschläge wurden gelöscht.",
  "memoria.deleteRecord": "Löschen",
  "memoria.searchRegion": "Erinnerungen suchen",
  "memoria.search": "Suchen",
  "memoria.searchPlaceholder": "Erinnerungen suchen",
  "memoria.noMemoriesFound": "Keine Erinnerungen gefunden",
  "memoria.emptyFiltered": "Nichts passt zu deiner Suche.",
  "memoria.emptyFresh":
    "Keiko hat noch nichts über dich gelernt. Was es aus deinen Chats lernt, erscheint hier.",
  "memoria.memoryRecords": "Erinnerungsdatensätze",
  "memoria.memoryList": "Erinnerungsliste",
  "memoria.memoryFound": "1 Erinnerung gefunden",
  "memoria.memoriesFound": "{count} Erinnerungen gefunden",
  "memoria.loadingMemories": "Erinnerungen werden geladen…",
  "memoria.backToWorkspace": "Zurück zum Workspace",
  "memoria.journal.open": "Journal",
  "memoria.journal.title": "Erinnerungsjournal",
  "memoria.journal.description":
    "Was Keiko zuletzt aus deinen Gesprächen gelernt hat. Du kannst hier alles löschen.",
  "memoria.journal.loading": "Aktuelle Erfassungen werden geladen…",
  "memoria.journal.loaded": "{count} aktuelle Erfassungen geladen",
  "memoria.journal.emptyTitle": "Keine aktuellen Erfassungen",
  "memoria.journal.emptyBody":
    "Neue Erinnerungen erscheinen hier, nachdem MemoriaViva sie aus einem Gespräch erfasst hat.",
  "memoria.journal.list": "Aktuelle Erinnerungserfassungen",
  "memoria.journal.contentUnavailable": "Erinnerungsinhalt ist nicht verfügbar",
  "memoria.journal.refusedBody":
    "Erfassung durch Richtlinie abgelehnt. Es wurde kein Inhalt gespeichert.",
  "memoria.journal.forgottenBody": "Du hast einen Eintrag gelöscht.",
  "memoria.journal.surface": "Oberfläche {surface}",
  "memoria.journal.surface.unknown": "Herkunft nicht erfasst",
  "memoria.journal.surface.memoryWindow": "MemoriaViva",
  "memoria.journal.surface.voice": "Sprache",
  "memoria.journal.source": "Quelle {source}",
  "memoria.journal.reason": "Warum: {reason}",
  "memoria.journal.why.credential": "Es sah nach einem Passwort, Schlüssel oder Zugangsdaten aus.",
  "memoria.journal.why.identifier":
    "Es enthielt eine persönliche Kennung, etwa eine IBAN, eine Telefonnummer oder eine Kundennummer.",
  "memoria.journal.why.confidential":
    "Es enthielt eine geschützte Kennung, etwa eine IBAN, Steuer-ID oder Telefonnummer.",
  "memoria.journal.why.thirdParty": "Es ging um eine andere Person.",
  "memoria.journal.why.protectedTopic": "Es betraf ein geschütztes Thema, etwa Gesundheit.",
  "memoria.journal.why.instruction": "Es wollte ändern, wie Keiko arbeitet.",
  "memoria.journal.why.forgottenBefore": "Du hattest das schon einmal gelöscht.",
  "memoria.journal.why.forgotten": "Du hast es gelöscht.",
  "memoria.journal.why.kept": "Keiko merkt es sich für dich.",
  "memoria.journal.why.unsure": "Keiko war sich noch nicht sicher genug, es zu behalten.",
  "memoria.journal.why.operatorRestriction":
    "Die Einstellungen dieser Installation beschränken das Lernen.",
  "memoria.journal.why.modeRestriction":
    "Dieser Modus speichert keine Team- oder Projekterinnerungen.",
  "memoria.journal.why.unverifiedVoice":
    "Keiko konnte die Herkunft des gesprochenen Textes nicht bestätigen.",
  "memoria.journal.why.rules": "Die Regeln von Keikos Gedächtnis haben das entschieden.",
  "memoria.journal.capturedAt": "Erfasst {time}",
  "memoria.journal.indicator.refused": "Abgelehnt",
  "memoria.journal.indicator.forgotten": "Gelöscht",
  "memoria.journal.forget": "Löschen",
  "memoria.journal.forgetting": "Wird gelöscht…",
  "memoria.journal.forgotten": "Eintrag gelöscht",
  "memoria.actions.correct": "Korrigieren",
  "memoria.actions.correctLabel": "Diese Erinnerung korrigieren",
  "memoria.actions.pin": "Anheften",
  "memoria.actions.pinEntry": "{entry} anheften",
  "memoria.actions.unpin": "Lösen",
  "memoria.actions.unpinEntry": "{entry} lösen",
  "memoria.dialog.correctTitle": "Erinnerung korrigieren",
  "memoria.dialog.body": "Das weiß Keiko",
  "memoria.dialog.metadata": "Schlagwörter und Vertraulichkeit",
  "memoria.dialog.tags": "Schlagwörter",
  "memoria.dialog.sensitivity": "Vertraulichkeit",
  "memoria.dialog.sensitivity.public": "Öffentlich",
  "memoria.dialog.sensitivity.confidential": "Vertraulich",
  "memoria.dialog.sensitivity.restricted": "Streng vertraulich",
  "memoria.dialog.save": "Speichern",
  "memoria.dialog.editConflict":
    "Diese Erinnerung wurde während der Bearbeitung geändert. Dein Entwurf ist noch da. Kopiere ihn, bevor du die aktuelle Erinnerung erneut öffnest.",
  "memoria.dialog.saving": "Speichere…",
  "memoria.dialog.confirmedCorrectionRefused":
    "Keiko konnte diese Korrektur für die bestätigte Erinnerung nicht speichern.",
  "memoria.dialog.returnToMemory": "Zurück zur Erinnerung",
  "memoria.dialog.bodyRequired": "Text darf nicht leer sein.",
  "memoria.settings.budget": "Erinnerungskontext-Budget",
  "memoria.settings.budgetUnit": "Token",
  "memoria.settings.budgetHelp":
    "Begrenzt den MemoriaViva-Erinnerungskontext für die nächste Chat-Anfrage.",
  "chat.grounded.cancel": "Grounded-Anfrage abbrechen",
  "attachment.rejection.textOnly":
    "Das ausgewählte Modell kann keine Bilder sehen. Wähle ein Modell, das Bilder annimmt, oder beschreibe das Bild in deiner Nachricht.",
  "attachment.rejection.unsupported":
    "Dieses Bild kann nicht angehängt werden{mime}. Hänge es als PNG- oder JPEG-Bild an.",
  "attachment.rejection.oversized":
    "Die Datei ist größer als das Limit von 8 MiB. Wähle eine kleinere Datei oder fasse den Inhalt als Text zusammen.",
  "attachment.rejection.empty": "Leere Datei. Füge eine Datei mit Inhalt hinzu.",
  "attachment.voiceStaged": "Wird mit deinem nächsten gesprochenen Beitrag gesendet",

  "attachment.drop": "Dateien hier ablegen, um sie anzufügen",
  "attachment.attachFile": "Datei anfügen",
  "attachment.docOmittedLabel": "In dieser Antwort nicht berücksichtigtes Dokument:",
  "attachment.docsOmittedLabel": "In dieser Antwort nicht berücksichtigte Dokumente:",
  "attachment.docsOmittedHint":
    "Eine Frage hat nur begrenzt Platz für Dokumente. Hänge weniger oder kürzere Dokumente an.",
  "updates.versionLine": "Aktuell {current} -> Ziel {target}",
  "updates.versionUnavailable": "Aktuell {current}; neueste Version konnte nicht geprüft werden.",
  "updates.versionReleaseUnavailable":
    "Aktuell {current}; Update-Download-Informationen konnten nicht geprüft werden.",
  "updates.versionSetupRequired":
    "Aktuell {current}; Portable Setup ist für App-interne Updates erforderlich.",
  "updates.versionExternallyManaged":
    "Aktuell {current}; Updates werden außerhalb dieser App verwaltet.",
  "updates.versionInstalled": "Keiko läuft jetzt mit {version}.",
  "updates.loading": "Update-Status wird geprüft…",
  "updates.error.title": "Update-Status nicht verfügbar",
  "updates.error.load": "Update-Status konnte nicht vom lokalen Keiko-Backend geladen werden.",
  "updates.window.kicker": "Gesteuertes Update",
  "updates.backupBeforeInstall":
    "Um nach einem Datenbank-Upgrade zur alten Version zurückzukehren, brauchst du eine Sicherung von vor dem Update und die zugehörigen Schlüssel. Beende Keiko vor dem Update und kopiere den Datenordner.",
  "updates.primary.title": "Empfohlene Aktion",
  "updates.primary.available": "Prüfe die Statusauswirkungen und installiere, wenn du bereit bist.",
  "updates.primary.portableAvailable":
    "Klicke auf Update. Keiko lädt herunter, prüft, wendet an, startet neu und prüft die neue Version.",
  "updates.primary.current": "Kein Update verfügbar. Du kannst jederzeit erneut prüfen.",
  "updates.primary.unavailable":
    "Update-Verfügbarkeit konnte nicht geprüft werden. Prüfe erneut, wenn die Registry erreichbar ist.",
  "updates.primary.claimUnavailable":
    "Prüfe das Update erneut, bevor du installierst. Keiko benötigt eine neue, serverseitig bestätigte Update-Freigabe.",
  "updates.primary.releaseUnavailable":
    "Keiko kann die Update-Download-Informationen gerade nicht prüfen. Nutze diese Version weiter und prüfe später erneut.",
  "updates.primary.portableSetupRequired":
    "Führe den Portable-Setup-Ablauf vom Keiko-Launcher aus, bevor du App-interne Updates nutzt.",
  "updates.primary.portableExternallyManaged":
    "Nutze diese Version weiter. Updates für diese Installation müssen über den freigegebenen Rollout-Pfad erfolgen.",
  "updates.primary.policyDisabled":
    "Automatische Updates sind durch lokale Policy deaktiviert. Nutze diese Version weiter oder bitte deine Administration, Updates zu aktivieren.",
  "updates.primary.manual":
    "Automatische Installation ist nicht verfügbar. Folge den freigegebenen manuellen Anweisungen, starte Keiko neu und prüfe erneut.",
  "updates.primary.manualReview": "Beachte das lokale Zustandsrisiko vor der Installation.",
  "updates.primary.installed":
    "Das Update ist installiert. Keine weitere Aktion ist erforderlich, außer du möchtest nach einer neueren Version suchen.",
  "updates.primary.followUp":
    "Führe die Folgeaktion aus oder schiebe sie auf, bevor betroffene Workflows voll bereit sind.",
  "updates.primary.cancelled":
    "Das Update wurde abgebrochen. Versuche es erneut, wenn du bereit bist.",
  "updates.primary.failed":
    "Das Update wurde nicht abgeschlossen. Prüfe die Fehlerdetails vor einem erneuten Versuch.",
  "updates.primary.restartNow":
    "Keiko {version} ist bereit. Beim Neustart enden laufende Antworten und Aufgaben; gespeicherte Chats, Aufgaben und Dateien bleiben erhalten.",
  "updates.primary.running":
    "Das Update wird vorbereitet. Bis zum Neustart ändert sich für dich nichts.",
  "updates.primary.reviewPending":
    "Keiko liest zuerst, was die neue Version ändert, und bietet dann die Installation an.",
  "updates.primary.restart": "Neustart und Prüfung schließen das Update ab.",
  "updates.action.check": "Erneut prüfen",
  "updates.action.install": "Update installieren",
  "updates.action.updatePortable": "Keiko aktualisieren",
  "updates.action.retry": "Update erneut versuchen",
  "updates.action.restart": "Keiko neu starten",
  "updates.action.cancel": "Update abbrechen",
  "updates.action.verifyRestart": "Neustart prüfen",
  "updates.restart.summaryByHand": "Selbst neu starten",
  "updates.restart.running":
    "Keiko startet neu. Es öffnet sich gleich in einem neuen Browserfenster.",
  "updates.restart.notStarted": "Keiko hat nicht von selbst neu gestartet. Nutze den Befehl unten.",
  "updates.restart.noAnswer":
    "Keiko antwortet noch nicht. Öffnet sich kein Browserfenster, nutze den Befehl unten.",
  "updates.restart.otherRunning":
    "Ein anderes Keiko aus derselben Installation läuft noch. Beende es zuerst und starte dann dieses neu.",
  "updates.restart.stopFirst": "Beende Keiko zuerst mit Strg+C in dem Terminal, in dem es läuft.",
  "updates.restart.reopenedTitle": "Keiko wurde neu gestartet",
  "updates.restart.reopenedBody":
    "Keiko hat sich in einem neuen Browserfenster geöffnet. Dieses Fenster kannst du schließen.",
  "updates.restart.summary": "Neustart-Anweisungen",
  "updates.restart.ready": "Keiko {version} ist bereit. Ein Neustart schließt das Update ab.",
  "updates.restart.notDetected":
    "Neustart noch nicht erkannt. Führe den Neustart-Befehl aus und klicke danach erneut auf Neustart prüfen.",
  "updates.restart.verifyHelp": "Wenn Keiko wieder geöffnet ist, klicke auf Neustart prüfen.",
  "updates.restart.instructions":
    "Kopiere den Befehl unten, füge ihn in dein Terminal ein und drücke Enter.",
  "updates.restart.genericInstructions":
    "Starte Keiko mit demselben Launcher wie zuvor neu und kehre dann hierher zur Prüfung zurück.",
  "updates.restart.commandListLabel": "Neustart-Befehl",
  "updates.restart.commandLabel": "Keiko neu starten",
  "updates.check.checking": "Updates werden geprüft…",
  "updates.check.current": "Gerade geprüft. Kein neueres Update verfügbar.",
  "updates.check.reading":
    "Keiko lädt Version {version} und liest, was sie ändert. Bei langsamer Verbindung kann das einige Minuten dauern; du kannst weiterarbeiten.",
  "updates.check.packageIssue":
    "Gerade geprüft. Keiko kann das Update nicht selbst installieren; der Grund steht unten.",
  "updates.check.available": "Gerade geprüft. Ein neueres Update ist verfügbar.",
  "updates.check.unavailable": "Gerade geprüft. Update-Status konnte nicht geprüft werden.",
  "updates.check.releaseUnavailable":
    "Gerade geprüft. Keiko kann die Update-Download-Informationen weiterhin nicht prüfen.",
  "updates.check.portableSetupRequired":
    "Gerade geprüft. Portable Setup ist weiterhin erforderlich, bevor App-interne Updates funktionieren können.",
  "updates.status.portableVolume.notLocal": "Nicht auf einem lokalen Laufwerk",
  "updates.status.portableVolume.unverified": "Installationsordner nicht geprüft",
  "updates.check.portableVolume.notLocal":
    "Gerade geprüft. Keiko ist nicht auf einem lokalen Laufwerk installiert und kann sich deshalb nicht selbst aktualisieren.",
  "updates.check.portableVolume.unverified":
    "Gerade geprüft. Keiko konnte seinen Installationsordner nicht prüfen; versuch es gleich noch einmal.",
  "updates.portableVolume.notLocal.title": "Keiko ist nicht auf einem lokalen Laufwerk installiert",
  "updates.portableVolume.notLocal.body":
    "Keiko liegt in einem Netzwerkordner oder einem umgeleiteten Ordner. App-interne Updates funktionieren nur von der eigenen Festplatte dieses Computers.",
  "updates.portableVolume.notLocal.action":
    "Installiere Keiko auf einem lokalen Laufwerk dieses Computers und prüfe dann erneut.",
  "updates.portableVolume.unverified.title": "Keiko konnte seinen Installationsordner nicht prüfen",
  "updates.portableVolume.unverified.body":
    "Windows hat gerade zu langsam geantwortet. App-interne Updates pausieren, bis die Prüfung gelingt.",
  "updates.portableVolume.unverified.action":
    "Versuch es gleich noch einmal. Wenn es so bleibt, starte Keiko neu.",
  "updates.check.portableExternallyManaged":
    "Gerade geprüft. Diese Installation wird weiterhin außerhalb von Keiko verwaltet, daher sind App-interne Updates nicht verfügbar.",
  "updates.check.policyDisabled":
    "Gerade geprüft. Automatische Updates sind weiterhin durch lokale Policy deaktiviert.",
  "updates.check.manualStillRequired":
    "Manuelle Installation steht noch aus. Folge den freigegebenen manuellen Anweisungen, starte Keiko neu und prüfe erneut.",
  "updates.check.manualInstalled": "Update installiert. Keiko läuft jetzt mit {version}.",
  "updates.reconnecting":
    "Verbindung zum lokalen Keiko-Backend wird wiederhergestellt. Der letzte sichere Update-Fortschritt wird weiter angezeigt.",
  "updates.action.runRemediation": "Aktion ausführen",
  "updates.action.runDeferred": "Jetzt ausführen",
  "updates.action.defer": "Aufschieben",
  "updates.progress.label": "Update-Fortschritt",
  "updates.impact.title": "Auswirkung",
  "updates.impact.goingBack":
    "Startet die neue Version nicht, kehrt Keiko von selbst zur aktuellen zurück, solange diese Daten noch nicht umgewandelt wurden. Danach kann eine ältere Version sie möglicherweise nicht mehr öffnen.",
  "updates.impact.body": "Dieses Update betrifft lokalen Zustand.",
  "updates.manualReview.title": "Lokales Zustandsrisiko vor Installation",
  "updates.manualReview.body":
    "Dieses Update kann lokalen Zustand betreffen. Fahre nur fort, wenn du das Risiko unten akzeptierst.",
  "updates.manualReview.featureRisk":
    "{feature} könnte nach diesem Update nicht mehr funktionieren oder Wiederherstellung erfordern.",
  "updates.remediation.title": "Folgeaktion",
  "updates.remediation.plannedTitle": "Folgeaktion nach der Installation",
  "updates.remediation.plannedBody":
    "Dieses Update erfordert dies, nachdem das Paket installiert wurde.",
  "updates.remediation.deferredTitle": "Aufgeschobene Folgeaktion",
  "updates.remediation.deferredBody":
    "Vorerst übersprungen. Führe sie später aus, wenn betroffene Workflows voll bereit sein sollen.",
  "updates.remediation.failedTitle": "Folgeaktion fehlgeschlagen",
  "updates.remediation.failedBody":
    "Die Folgeaktion wurde nicht abgeschlossen. Führe sie erneut aus, bevor du fortfährst.",
  "updates.remediation.connectorSync":
    "In einem verbundenen Pod fehlt gespeicherter Text. Synchronisiere einen neuen Pod über dieselbe Verbindung. Prüfe seine Antworten, bevor du den alten Pod entfernst.",
  "updates.remediation.searchModelChange":
    "Schließe in Knowledge Pods den Suchmodellwechsel ab, wiederhole ihn oder verwirf ihn. Starte die Aktion dann erneut.",
  "updates.remediation.failedActionHelp":
    "Versuche diese Aktion erneut, um die Folgearbeit abzuschließen.",
  "updates.remediation.canComplete": "Alle erforderlichen Folgearbeiten sind abgeschlossen.",
  "updates.remediation.needsAction":
    "Führe diese Aktion aus oder verschiebe sie vor dem Abschluss.",
  "updates.remediation.userActionRequired":
    "Wähle, wie diese Aktion behandelt werden soll, bevor du das Update abschließt.",
  "updates.manual.title": "Manueller Update-Pfad",
  "updates.manual.body":
    "Keiko kann sich aus dieser Installation nicht sicher selbst aktualisieren. Folge den freigegebenen manuellen Anweisungen, starte Keiko neu und prüfe die Version danach hier.",
  "updates.package.installing":
    "Die neue Version wird neben der aktuellen installiert. Du kannst weiterarbeiten.",
  "updates.package.checking": "Die neue Version wird geprüft.",
  "updates.package.cancelled":
    "Das Update wurde abgebrochen. Die aktuelle Version ist unverändert.",
  "updates.package.failed.install":
    "npm konnte Keiko {version} nicht installieren. Die aktuelle Version ist unverändert.",
  "updates.package.failed.verification":
    "Das geladene Keiko {version} ist unvollständig oder nicht die geprüfte Version. Es wurde verworfen; die aktuelle Version ist unverändert.",
  "updates.package.failed.preparation":
    "Keiko konnte Version {version} nicht neben die aktuelle schreiben; die aktuelle ist unverändert. Prüfe den freien Speicherplatz und versuche es erneut.",
  "updates.package.failed.elsewhere":
    "Ein anderes Keiko aus derselben Installation bereitet gerade ein Update vor. Warte, bis es fertig ist, und versuche es erneut.",
  "updates.package.failed.other":
    "Das Update auf Keiko {version} wurde nicht abgeschlossen. Die aktuelle Version ist unverändert; du kannst es erneut versuchen.",
  "updates.package.failed.activation":
    "Keiko {version} ließ sich nicht starten oder nicht einwechseln. Die installierte Version bleibt in Gebrauch, es ging nichts verloren.",
  "updates.package.failed.filesInUse":
    "Ein anderes Programm hat Dateien von Keiko benutzt, deshalb wurde nicht auf {version} gewechselt. Die installierte Version bleibt in Gebrauch, es ging nichts verloren. Schließe andere Keiko-Fenster und Terminals und versuche es erneut.",
  "updates.package.failed.replaced":
    "Inzwischen wurde eine andere Version von Keiko installiert und bleibt in Gebrauch; die vorbereitete {version} wurde verworfen. Prüfe erneut, ob es ein Update gibt.",
  "updates.package.issue.npmUnavailable":
    "npm ließ sich auf diesem Computer nicht starten. Frage deine IT, ob npm für dieses Konto erlaubt ist, und prüfe dann erneut.",
  "updates.package.issue.folderNotWritable":
    "Dieses Konto darf nicht in den Ordner schreiben, in dem Keiko installiert ist. Es wurde nichts geändert. Bitte die Person, die Keiko installiert hat, den Befehl unten auszuführen.",
  "updates.package.issue.diskSpaceLow":
    "Die neue Version braucht neben der aktuellen etwa 1,5 GB freien Speicherplatz. Schaffe Platz und prüfe erneut.",
  "updates.package.issue.signInRequired":
    "Deine npm-Registry verlangt eine Anmeldung oder erlaubt diesem Konto nicht, Keiko zu laden. Melde dich in einem Terminal bei npm an und prüfe erneut.",
  "updates.package.issue.checksumMismatch":
    "Das geladene Paket passt nicht zu seiner veröffentlichten Prüfsumme. Keiko hat es verworfen. Prüfe später erneut.",
  "updates.package.issue.unreadable":
    "Das geladene Paket ließ sich nicht lesen, daher weiß Keiko nicht, was es ändert. Keiko hat es verworfen.",
  "updates.package.issue.downloadFailed":
    "Keiko konnte die neue Version nicht aus deiner npm-Registry laden. Prüfe die Verbindung und dann das Update erneut.",
  "updates.manual.default":
    "Nutze deinen freigegebenen Paketverwaltungsprozess, starte Keiko neu und prüfe erneut.",
  "updates.manual.stepCommand":
    "Folge den freigegebenen manuellen Anweisungen außerhalb von Keiko.",
  "updates.manual.stepRestart": "Starte Keiko mit deinem normalen Launcher neu.",
  "updates.manual.stepCheck": "Kehre hierher zurück und prüfe erneut die neue Version.",
  "updates.manual.instructionsSummary": "Manuelle Update-Anweisungen",
  "updates.manual.copyInstructionLabel": "Freigegebene manuelle Anweisung",
  "updates.manual.copyCommandLabel": "Freigegebener Update-Befehl",
  "updates.manual.commandListLabel": "Paketmanager-Befehle",
  "updates.manual.copyInstructions": "Manuelle Anweisungen kopieren",
  "updates.manual.copyCommand": "Befehl kopieren",
  "updates.manual.copyNpmCommand": "npm-Befehl kopieren",
  "updates.manual.copyYarnCommand": "Yarn-Befehl kopieren",
  "updates.manual.copyCopied": "Kopiert",
  "updates.manual.copySelectedShort": "Text ausgewählt",
  "updates.manual.copyFailedShort": "Kopieren fehlgeschlagen",
  "updates.manual.finish":
    "Nachdem das manuelle Update abgeschlossen ist und Keiko neu gestartet wurde, hier verifizieren.",
  "updates.manual.releaseLink": "Versionshinweise öffnen",
  "updates.portableManual.title": "Portables Update braucht Aufmerksamkeit",
  "updates.portableManual.body":
    "Keiko kann dieses portable Update gerade nicht automatisch abschließen. Die aktuelle Version bleibt nutzbar.",
  "updates.portableManual.retry":
    "Versuche es erneut, nachdem Netzwerk-, Release-Metadaten- oder lokale Installationsort-Probleme gelöst sind.",
  "updates.portableManual.current":
    "Nutze die aktuelle Keiko-Version weiter; dieses Update hat sie nicht ersetzt.",
  "updates.portableManual.details":
    "Öffne unten die technischen Details für den redigierten Grund, warum Keiko das Update blockiert.",
  "updates.portableManual.download":
    "Falls nötig, lade auf der Release-Seite das passende Plattform-Artefakt manuell herunter.",
  "updates.portableManual.integrityTitle": "Update aus Sicherheitsgründen blockiert",
  "updates.portableManual.integrityBody":
    "Keiko konnte nicht nachweisen, dass diese Update-Datei die offizielle Release-Datei ist. Deine aktuelle Keiko-Version wurde nicht geändert.",
  "updates.portableManual.integrityKeepUsing": "Nutze Keiko normal weiter.",
  "updates.portableManual.integrityRetry":
    "Versuche es später erneut, nachdem das Release korrigiert wurde.",
  "updates.portableManual.integrityDoNotInstall":
    "Installiere dieses heruntergeladene Update nicht manuell.",
  "updates.portableManual.integrityDetails":
    "Öffne die technischen Details unten nur, wenn IT oder ein Release Owner den Verifizierungsgrund braucht.",
  "updates.portableManual.finish": "Prüfe nach dem Beheben des Problems von hier aus erneut.",
  "updates.portableManual.releaseLink": "Manuellen Download öffnen",
  "updates.portableSetup.title": "Portable Setup erforderlich",
  "updates.portableSetup.body":
    "Dieser Keiko-Ordner wird noch nicht vom Launcher verwaltet, daher kann Keiko sich nicht aus der App heraus aktualisieren.",
  "updates.portableSetup.useLauncher":
    "Starte Keiko über den Portable Launcher, damit das verwaltete Setup abgeschlossen werden kann.",
  "updates.portableSetup.keepUsing":
    "Nutze die aktuelle Keiko-Version weiter; dieses Update hat sie nicht ersetzt.",
  "updates.portableSetup.checkAgain": "Prüfe erneut, nachdem das Launcher-Setup abgeschlossen ist.",
  "updates.portableExternallyManaged.title": "Updates werden durch deine Organisation verwaltet",
  "updates.portableExternallyManaged.body":
    "Diese Keiko-Installation wird außerhalb der App verwaltet, daher ersetzt Keiko sie nicht von hier aus.",
  "updates.portableExternallyManaged.keepUsing":
    "Nutze die aktuelle Keiko-Version weiter; dieses Update hat sie nicht ersetzt.",
  "updates.portableExternallyManaged.admin":
    "Installiere eine neuere Version nur über den freigegebenen Software-Rollout oder deine Administration.",
  "updates.portableExternallyManaged.checkAgain":
    "Prüfe erneut, nachdem der freigegebene Rollout abgeschlossen ist.",
  "updates.portablePolicy.title": "Automatische Updates durch Policy deaktiviert",
  "updates.portablePolicy.body":
    "Keiko kann dieses Update nicht anwenden, weil lokale Policy App-interne Update-Änderungen deaktiviert. Die aktuelle Version bleibt nutzbar.",
  "updates.portablePolicy.keepUsing":
    "Nutze die aktuelle Keiko-Version weiter; dieses Update hat sie nicht ersetzt.",
  "updates.portablePolicy.admin":
    "Bitte deine Administration oder den Rollout-Verantwortlichen, Updates zu aktivieren oder den freigegebenen Rollout bereitzustellen.",
  "updates.portablePolicy.checkAgain": "Prüfe erneut, nachdem sich die Policy geändert hat.",
  "updates.portablePolicy.finish": "Prüfe nach der Policy-Änderung von hier aus erneut.",
  "updates.patchNotes.summary": "Versionshinweise",
  "updates.patchNotes.beforeUpdate": "Vor der Aktualisierung",
  "updates.patchNotes.security": "Sicherheit",
  "updates.patchNotes.new": "Neu",
  "updates.patchNotes.improved": "Verbessert",
  "updates.patchNotes.fixed": "Behoben",
  "updates.patchNotes.knownLimits": "Bekannte Einschränkungen",
  "updates.patchNotes.otherChanges": "Weitere Änderungen",
  "updates.patchNotes.oneChange": "1 Änderung",
  "updates.patchNotes.changeCount": "{count} Änderungen",
  "updates.patchNotes.fullRelease": "Vollständige Versionshinweise öffnen",
  "updates.patchNotes.previewLimited": "Die Liste in Keiko zeigt nur einen Teil der Änderungen.",
  "updates.patchNotes.releaseHistory": "Release-Verlauf öffnen",
  "sourceNotice.login-missing.title": "Zugang zur Paketquelle einrichten",
  "sourceNotice.login-missing.text": "Trage deine Zugangsdaten ein oder bitte deine IT darum.",
  "sourceNotice.login-rejected.title": "Anmeldung bei der Paketquelle abgelaufen oder falsch",
  "sourceNotice.login-rejected.text": "Erneuere deine Zugangsdaten oder bitte deine IT darum.",
  "sourceNotice.access-denied.title": "Kein Zugriff auf ein Paket",
  "sourceNotice.access-denied.text": "Bitte die Verwaltung deiner Paketquelle um Leserecht.",
  "sourceNotice.offline.title": "Der Updatedienst ist vorübergehend nicht verfügbar",
  "sourceNotice.offline.text": "Versuche es später erneut.",
  "sourceNotice.npm": "npm-Paketquelle",
  "sourceNotice.github": "GitHub Releases",
  "sourceNotice.mirror": "Release-Spiegel",
  "sourceNotice.rate-limited.title": "Die Paketquelle begrenzt die Anfragen",
  "sourceNotice.rate-limited.text": "Warte ein paar Minuten und versuche es erneut.",
  "sourceNotice.proxy-blocked.title": "Der Proxy blockiert die Verbindung",
  "sourceNotice.proxy-blocked.text": "Bitte die IT, den Zugriff auf die Updatequelle freizugeben.",
  "sourceNotice.proxy-auth-required.title": "Der Proxy verlangt eine Anmeldung",
  "sourceNotice.proxy-auth-required.text":
    "Prüfe deine Proxy-Anmeldung mit der IT und versuche es erneut.",
  "sourceNotice.unreachable.title": "Die Paketquelle ist nicht erreichbar",
  "sourceNotice.unreachable.text": "Prüfe Netzwerk oder VPN und versuche es erneut.",
  "sourceNotice.certificate-unknown.title": "Zertifikat der Paketquelle ist unbekannt",
  "sourceNotice.certificate-unknown.text": "Bitte deine IT, das Firmenzertifikat zu installieren.",
  "sourceNotice.certificate-invalid.title": "Zertifikat der Paketquelle ist ungültig",
  "sourceNotice.certificate-invalid.text":
    "Es ist abgelaufen oder passt nicht zur Adresse. Gib die Details an deine IT weiter.",
  "sourceNotice.login-unusable.title": "Zugriffstoken für die Paketquelle hinterlegen",
  "sourceNotice.login-unusable.text":
    "Dein Passwort ist zu kurz, unvollständig oder unlesbar. Deine IT gibt dir ein Token.",
  "sourceNotice.safe": "Dateien und Aufgabe sind sicher.",
  "sourceNotice.retry": "Erneut versuchen",
  "sourceNotice.details": "Technische Details",
  "sourceNotice.cause": "Ursache",
  "sourceNotice.status": "Status",
  "sourceNotice.file": "Datei",
  "updates.details.summary": "Technische Details und Logs",
  "updates.details.registry": "Registry",
  "updates.details.releaseMetadata": "Release-Metadaten",
  "updates.details.installMode": "Installationsmodus",
  "updates.details.installModePortableManaged": "portable-managed",
  "updates.details.remediation": "Reparatur",
  "updates.details.installLog": "Installer-Ausgabe",
  "gitChangeScope.status.current": "Aktuell",
  "gitChangeScope.status.stale": "Veraltet",
  "gitChangeScope.status.partial": "Teilweise",
  "gitChangeScope.status.fallback": "Ersatzweise",
  "gitChangeScope.status.blocked": "Blockiert",
  "gitChangeScope.status.failed": "Fehlgeschlagen",
  "gitChangeScope.status.connecting": "Verbindet",
  "gitChangeScope.pending.accessible": "Git-Änderungsverbindung wird vorbereitet: {label}",
  "gitChangeScope.pending.detail": "Git-Änderungskontext wird vorbereitet",
  "gitChangeScope.counts.file": "{count} geänderte Datei",
  "gitChangeScope.counts.files": "{count} geänderte Dateien",
  "gitChangeScope.counts.withOmitted": "{shown} von {total} Dateien angezeigt",
  "gitChangeScope.pill.accessible": "Git-Änderung: {label}",
  "gitChangeScope.refresh.aria": "{label} aktualisieren",
  "gitChangeScope.refresh.title": "Vergleich aktualisieren",
  "gitChangeScope.refresh.error": "Die verbundene Git-Änderung konnte nicht aktualisiert werden.",
  "gitChangeScope.disconnect.aria": "{label} vom Chat trennen",
  "gitChangeScope.disconnect.title": "{label} vom Chat trennen",
  "gitChangeScope.disconnect.error": "Die verbundene Git-Änderung konnte nicht getrennt werden.",
  "gitChangeScope.announcement.removed": "Verbundene Git-Änderung entfernt.",
  "gitChangeScope.announcement.connected": "Git-Änderung verbunden.",
  "gitChangeScope.announcement.stale":
    "Die verbundene Git-Änderung ist veraltet; zum Fortfahren aktualisieren.",
  "gitChangeScope.blocked.detachedHead":
    "Blockiert: HEAD des Repositorys ist losgelöst (detached).",
  "gitChangeScope.blocked.unbornHead": "Blockiert: Das Repository enthält noch keine Commits.",
  "gitChangeScope.blocked.missingRef":
    "Blockiert: Die ausgewählte Referenz konnte nicht aufgelöst werden.",
  "gitChangeScope.blocked.identicalRefs":
    "Blockiert: Basis- und Head-Branch müssen unterschiedlich sein.",
  "gitChangeScope.blocked.noPullRequest":
    "Blockiert: Für diesen Branch wurde kein offener Pull Request gefunden.",
  "gitChangeScope.blocked.ambiguousPullRequest":
    "Blockiert: Mehr als ein offener Pull Request passt zu diesem Branch.",
  "gitChangeScope.blocked.readerUnauthorized":
    "Blockiert: Der GitHub-Lesezugriff ist für dieses Repository nicht autorisiert.",
  "gitChangeScope.blocked.remoteUnresolved":
    "Blockiert: Das Remote des Repositorys konnte nicht aufgelöst werden.",
  "gitChangeScope.blocked.repositoryUnavailable": "Blockiert: Das Repository ist nicht verfügbar.",
  "gitChangeScope.blocked.snapshotUnavailable":
    "Blockiert: Der Vergleich konnte nicht erfasst werden.",
  "gitChangeScope.blocked.snapshotFailed":
    "Blockiert: Das Erfassen des Vergleichs ist fehlgeschlagen.",
  "gitChangeScope.blocked.chatProjectUnavailable":
    "Blockiert: Das Projekt des Chats ist nicht verfügbar.",
  "gitChangeScope.connect.title": "Git-Änderung mit Chat verbinden",
  "gitChangeScope.connect.description":
    "Verbinde den Vergleich dieses Repositorys mit einem Chat, um dessen Pull-Request-Beschreibung zu erstellen und zu verfeinern.",
  "gitChangeScope.connect.chatLabel": "Chat",
  "gitChangeScope.connect.chatPlaceholder": "Chat auswählen",
  "gitChangeScope.connect.modeLabel": "Vergleich",
  "gitChangeScope.connect.modeComparison": "Exakter Vergleich von Basis und Head",
  "gitChangeScope.connect.modePullRequest": "Offener Pull Request für diesen Branch",
  "gitChangeScope.connect.baseLabel": "Basis-Branch",
  "gitChangeScope.connect.headLabel": "Head-Branch",
  "gitChangeScope.connect.submit": "Verbinden",
  "gitChangeScope.connect.cancel": "Abbrechen",
  "gitChangeScope.connect.openButton": "Mit Chat verbinden",
  "gitChangeScope.connect.newChat": "Neuer Chat für dieses Repository",
  "gitChangeScope.connect.noChats": "In diesem Repository wurde noch kein Chat gestartet.",
  "gitChangeScope.connect.newChatHint":
    "Keiko benennt den Chat nach dem Branch. Du findest ihn im Chatverlauf.",
  "gitChangeScope.connect.noBaseBranch":
    "Wähle einen anderen Basis-Branch, bevor du diese Git-Änderung verbindest.",
  "gitChangeScope.connect.chatLoadError":
    "Die Chats für dieses Repository konnten nicht geladen werden.",
  "gitChangeScope.savedRefreshUnavailable":
    "Git-Änderung gespeichert. Die Chat-Ansicht konnte nicht vollständig aktualisiert werden.",
  "gitChangeScope.connect.error": "Diese Git-Änderung konnte nicht mit dem Chat verbunden werden.",
  "gitChangeScope.description.preview": "Vorschau",
  "gitChangeScope.description.previewAria": "Vorschau der Beschreibung für {label}",
  "gitChangeScope.description.approve": "Genehmigen",
  "gitChangeScope.description.approveAria": "Beschreibung für {label} genehmigen",
  "gitChangeScope.description.apply": "Auf PR übernehmen",
  "gitChangeScope.description.applyAria": "Beschreibung auf {label} übernehmen",
  "gitChangeScope.description.error": "Die Beschreibungsaktion konnte nicht abgeschlossen werden.",
  "context.details.aria": "Details zur Kontextzusammenstellung",
  "context.details.hint":
    "Geschätzte Tokens der ausgewählten Quellenausschnitte mit {estimator}. Beim Einpassen in die Modellanfrage können Ausschnitte reduziert werden; die Formatierung benötigt zusätzliche Tokens. Die Gesprächsanzeige umfasst die gesamte Anfrage einschließlich Nachrichten und Systemanweisungen.",
  "context.details.title": "Quellenkontext",
  "context.pressure.low": "Niedrig",
  "context.pressure.moderate": "Mittel",
  "context.pressure.high": "Hoch",
  "context.pressure.exceeded": "Überschritten",
  "context.meta.tokens": "{tokens} geschätzte Quellen-Tokens",
  "context.meta.pressure": "Budgetdruck: {pressure}",
  "context.meta.lanes": "Kontextbereiche: {count}",
  "context.compaction.active": "Verlaufskompaktierung verwendet",
  "context.compaction.inactive": "Keine Verlaufskompaktierung",
  "context.metric.estimator": "Schätzer",
  "context.metric.assembledEstimate": "Schätzung der ausgewählten Quellenausschnitte",
  "context.metric.tokensShort": "{tokens} Tok.",
  "context.metric.budgetPressure": "Budgetdruck",
  "context.metric.compaction": "Verlaufskompaktierung",
  "context.lane.system": "Systemanweisungen",
  "context.lane.task": "Nutzeraufgabe",
  "context.lane.plan": "Aktueller Plan",
  "context.lane.repository": "Dateiausschnitte",
  "context.lane.tools": "Werkzeugergebnisse",
  "context.lane.memory": "Arbeitsgedächtnis",
  "context.lane.history": "Zusammenfassung des Verlaufs",
  "context.lane.verification": "Prüfnachweise",
  "taskWorkspace.dirty.short": "geändert",
  "taskWorkspace.status.none": "Kein aktiver Task Workspace",
  "taskWorkspace.status.active": "Aktiv: {taskId} auf {branch} ({lifecycle}, {health})",
  "taskWorkspace.trigger.noActive": "Task-Workspaces: kein aktiver Workspace",
  "taskWorkspace.trigger.active": "Task-Workspaces: {taskId}",
  "taskWorkspace.title": "Task Workspace",
  "taskWorkspace.panel.aria": "Task-Workspace-Kontext",
  "taskWorkspace.action.pause": "Pausieren",
  "taskWorkspace.action.resume": "Fortsetzen",
  "taskWorkspace.action.prepareHandoff": "Handoff vorbereiten",
  "taskWorkspace.action.clearActive": "Aktiven Workspace lösen",
  "taskWorkspace.action.refresh": "Aktualisieren",
  "taskWorkspace.action.active": "Aktiv",
  "taskWorkspace.action.switch": "Wechseln",
  "taskWorkspace.action.repair": "Reparieren",
  "taskWorkspace.loading": "Workspaces werden geladen…",
  "taskWorkspace.status.updating": "Task Workspace wird aktualisiert…",
  "taskWorkspace.status.reconciled": "Task Workspaces aktualisiert.",
  "taskWorkspace.error.runActive":
    "Ein Coding-Lauf ist noch aktiv. Öffne diesen Lauf in der Coding Workbench und wähle „Lauf anhalten“, dann versuche es erneut.",
  "taskWorkspace.reason.busy": "Eine andere Workspace-Aktion wird gerade ausgeführt.",
  "taskWorkspace.reason.switchUnavailable":
    "Es kann nur zu Workspaces gewechselt werden, die aktiv, pausiert oder handoff-bereit sind oder den Status „Wiederherstellung erforderlich“ haben.",
  "taskWorkspace.reason.pauseUnavailable": "Nur ein aktiver Workspace kann pausiert werden.",
  "taskWorkspace.reason.resumeUnavailable": "Nur ein pausierter Workspace kann fortgesetzt werden.",
  "taskWorkspace.reason.handoffUnavailable":
    "Nur aktive oder pausierte Workspaces können für einen Handoff vorbereitet werden.",
  "taskWorkspace.reason.handoffDirty":
    "Committe oder stashe ungesicherte Änderungen, bevor du einen Handoff vorbereitest.",
  "taskWorkspace.noneManaged": "Noch keine verwalteten Task Workspaces vorhanden.",
  "taskWorkspace.inventoryUnavailable":
    "Die Liste der Task Workspaces konnte nicht gelesen werden. Die oben angezeigte aktive Bindung gilt weiterhin. Versuche es über „Aktualisieren“ erneut.",
  "taskWorkspace.list": "Task Workspaces",
  "relationships.health.toggleAria": "Graph-Health-Ansicht umschalten",
  "relationships.health.hide": "Health ausblenden",
  "relationships.health.show": "Graph Health",
  "relationships.create.aria": "Neue Relationship erstellen",
  "relationships.list.empty":
    "Keine aktiven Beziehungen. Wähle „+ Neue Beziehung“ oder verbinde eine Quelle.",
  "relationships.list.noMatches": "Keine Beziehungen entsprechen dem aktuellen Filter.",
  "relationships.create.button": "+ Neue Beziehung",
  "relationships.health.panelTitle": "Graph Health",
  "relationships.health.refresh": "Aktualisieren",
  "relationships.health.refreshAria": "Graph-Health-Prüfung erneut ausführen",
  "relationships.health.retry": "Erneut versuchen",
  "relationships.health.running": "Health-Prüfung läuft…",
  "relationships.health.loadFailed": "Die Graph-Health-Prüfung konnte nicht geladen werden.",
  "relationships.health.checkedAtPrefix": "Geprüft am",
  "relationships.health.scopeNote":
    "Summen und Befunde umfassen alle Relationships dieser Keiko-Installation — nicht nur das aktuelle Projekt.",
  "relationships.health.totalsLabel": "Lifecycle-Summen (installationsweit)",
  "relationships.health.healthyTitle": "Fehlerfrei",
  "relationships.health.healthyBody": "Es wurden keine Defekte im Relationship-Graph gefunden.",
  "relationships.health.partial.title": "Unvollständiger Scan – nicht aussagekräftig",
  "relationships.health.partial.body":
    "Der Scan hat seine Grenze erreicht, bevor er fertig war. Das ist deshalb kein Nachweis für Fehlerfreiheit. Im geprüften Teil des Graphen wurden keine Defekte gefunden.",
  "relationships.health.partial.note":
    "Dieser Scan hat seine Grenze erreicht, bevor er fertig war — jede Zahl unten ist eine Untergrenze.",
  "relationships.health.partial.categories": "Begrenzte Kategorien: {categories}.",
  "relationships.health.inspectAria":
    "{type}-Relationship von {source} nach {target} prüfen, Lifecycle {lifecycle}",
  "relationships.health.category.aria": "{label} ({count})",
  "relationships.health.category.ariaAtLeast": "{label} (mindestens {count})",
  "relationships.health.category.showingFirst": "Es werden die ersten {cap} von {count} gezeigt.",
  "relationships.health.category.truncated":
    "Es existieren mehr {category}, als die begrenzte Abfrage geliefert hat. Behebe die aufgeführten Einträge und führe die Health-Prüfung erneut aus.",
  "relationships.health.category.boundedEmpty":
    "Der Scan dieser Kategorie hat seine Grenze erreicht, bevor er fertig war — hier können Befunde fehlen.",
  "relationships.health.category.invalid.label": "Ungültige Referenzen",
  "relationships.health.category.invalid.help":
    "Ein Endpunkt verweist nicht mehr auf ein lebendes Objekt im Arbeitsbereich.",
  "relationships.health.category.blocked.label": "Blockiert",
  "relationships.health.category.blocked.help":
    "Eine Richtlinie oder ein Endpunktzustand blockiert diese Relationship.",
  "relationships.health.category.failed.label": "Fehlgeschlagen (widerrufen)",
  "relationships.health.category.failed.help":
    "Die Relationship hat den Endzustand „widerrufen“ erreicht.",
  "relationships.health.category.cycle.label": "Zyklus-Beteiligte",
  "relationships.health.category.cycle.help":
    "Diese Relationships sind Teil eines Abhängigkeitszyklus.",
  "relationships.health.category.stale.label": "Veraltet",
  "relationships.health.category.stale.help":
    "Eine Health-Prüfung hat mindestens einen Endpunkt als derzeit nicht lebend eingestuft.",
  "relationships.health.category.orphaned.label": "Verwaiste Endpunkte",
  "relationships.health.category.orphaned.help":
    "Endpunkte, die an keiner lebenden Relationship beteiligt sind.",
  "relationships.list.resetToDefaults": "Auf Standard zurücksetzen",
  "relationships.impact.unavailableValue": "Nicht verfügbar",
  "relationships.impact.failed": "Die Impact-Analyse konnte nicht geladen werden.",
  "relationships.impact.retry": "Impact erneut laden",
  "relationships.impact.cardAria": "Begrenzte Impact-Analyse",
  "relationships.list.typeExample": "z. B. reads-context",
  "relationships.list.more": "{count} weitere: {summary}",
  "relationships.create.endpointExample": "ID des Elements",
  "relationships.impact.loading": "Loading…",
  "relationships.impact.none": "In dieser Richtung sind keine weiteren Objekte betroffen.",
  "relationships.impact.downstreamTitle": "Auswirkung nach unten",
  "relationships.impact.downstreamHelp":
    "Objekte, zu denen das Ziel dieser Relationship führt. Löschen oder Widerrufen kann sie betreffen.",
  "relationships.impact.upstreamTitle": "Auswirkung nach oben",
  "relationships.impact.upstreamHelp": "Objekte, die von der Quelle dieser Relationship abhängen.",
  "relationships.impact.truncated":
    "Der Walk hat eine Grenze erreicht, bevor der Graph vollständig durchlaufen war; es können mehr Objekte betroffen sein als gezeigt.",
  "relationships.impact.showingFirst": "Es werden die ersten {cap} von {count} Objekten gezeigt.",
  "relationships.impact.pathRelationship": "{count} Relationship auf dem Pfad",
  "relationships.impact.pathRelationships": "{count} Relationships auf dem Pfad",
  "relationships.impact.inspectAria": "{type}-Relationship von {source} nach {target} prüfen",
  "atlassianConnectors.title": "Atlassian-Connectoren",
  "atlassianConnectors.subtitle":
    "Confluence- und Jira-Connectoren registrieren, Bereiche synchronisieren und gesteuerte Schreibaktionen prüfen.",
  "atlassianConnectors.section.connectors": "Connectoren",
  "atlassianConnectors.loading": "Connectoren werden geladen…",
  "atlassianConnectors.loadFailed": "Connectoren konnten nicht geladen werden.",
  "atlassianConnectors.retry": "Erneut versuchen",
  "atlassianConnectors.createFailed.invalid":
    "Keiko hat diese Angaben nicht angenommen. Prüfe Adresse und Zugriffstoken und erstelle den Pod dann erneut.",
  "atlassianConnectors.createFailed.limit":
    "Für eine weitere Verbindung ist kein Platz mehr. Entferne eine, die du nicht mehr nutzt, und erstelle den Pod dann erneut.",
  "atlassianConnectors.createFailed.conflict":
    "Diese Verbindung wurde bereits angelegt. Schließe den Dialog und sieh in der Liste nach.",
  "atlassianConnectors.createFailed.other":
    "Die Verbindung konnte nicht angelegt werden. Erstelle den Pod erneut. Schlägt es wieder fehl, exportiere das Aktivitätsprotokoll für den Support.",
  "atlassianConnectors.empty":
    "Noch keine Connectoren. Füge einen hinzu, um Confluence-Bereiche oder Jira-Projekte zu synchronisieren.",
  "atlassianConnectors.provider.confluence": "Confluence",
  "atlassianConnectors.provider.jira": "Jira",
  "atlassianConnectors.list.added": "Hinzugefügt",
  "atlassianConnectors.list.health": "Status",
  "atlassianConnectors.list.healthUnknown": "Noch nicht geprüft",
  "atlassianConnectors.routeError.title":
    "Bei den Atlassian-Connectoren ist ein Fehler aufgetreten",
  "atlassianConnectors.routeError.body":
    "Diese Seite konnte nicht dargestellt werden. Deine Connectoren und deren Einstellungen sind davon nicht betroffen.",
  "atlassianConnectors.routeError.retry": "Erneut versuchen",
  "atlassianConnectors.list.manage": "Verwalten",
  "atlassianConnectors.list.delete": "Löschen",
  "atlassianConnectors.delete.confirm":
    "Diesen Connector löschen? Die gespeicherte Anmeldeinformation wird entfernt.",
  "atlassianConnectors.delete.cancel": "Connector behalten",
  "atlassianConnectors.delete.confirmButton": "Connector löschen",
  "atlassianConnectors.add.open": "Connector hinzufügen",
  "atlassianConnectors.add.provider": "Anbieter",
  "atlassianConnectors.add.displayName": "Name",
  "atlassianConnectors.add.displayNamePlaceholder": "z. B. Engineering Confluence",
  "atlassianConnectors.add.baseUrl": "Adresse",
  "atlassianConnectors.add.baseUrlPlaceholder": "https://ihre-domain.atlassian.net",
  "atlassianConnectors.add.email": "Konto-E-Mail",
  "atlassianConnectors.add.emailPlaceholder": "sie@example.com",
  "atlassianConnectors.add.token": "Zugriffstoken",
  "atlassianConnectors.add.tokenPlaceholder": "Zugriffstoken einfügen",
  "atlassianConnectors.add.tokenHint":
    "Das Zugriffstoken wird sicher gespeichert und nach dem Speichern nie wieder angezeigt.",
  "atlassianConnectors.add.submit": "Connector speichern",
  "atlassianConnectors.add.saving": "Wird gespeichert…",
  "atlassianConnectors.add.cancel": "Abbrechen",
  "atlassianConnectors.validation.displayName": "Gib einen Namen für diesen Connector ein.",
  "atlassianConnectors.validation.baseUrl":
    "Gib eine HTTPS-Adresse ohne eingebettete Anmeldedaten, Query oder Fragment ein.",
  "atlassianConnectors.validation.email": "Gib die Konto-E-Mail für das Zugriffstoken ein.",
  "atlassianConnectors.validation.token": "Füge das Zugriffstoken ein.",
  "atlassianConnectors.verify.button": "Verbindung prüfen",
  "atlassianConnectors.verify.verifying": "Wird geprüft…",
  "atlassianConnectors.verify.ok.label": "Verbindung geprüft",
  "atlassianConnectors.verify.ok.copy": "Die Anmeldeinformation wurde erfolgreich authentifiziert.",
  "atlassianConnectors.verify.auth-failed.label": "Authentifizierung fehlgeschlagen",
  "atlassianConnectors.verify.auth-failed.copy":
    "Das Token wurde abgelehnt. Es ist möglicherweise abgelaufen oder widerrufen worden. Erstelle in Jira ein neues Token, ersetze es hier und verifiziere erneut.",
  "atlassianConnectors.verify.auth-unverified.label": "Nicht bestätigt",
  "atlassianConnectors.verify.auth-unverified.copy":
    "Die Antwort stammt nicht von Jira selbst, zum Beispiel weil ein Anmelde-Proxy oder eine Sicherheitsprüfung geantwortet hat. Das Token wurde nicht abgelehnt und nichts wurde geändert. Melde dich erneut an oder versuche es später noch einmal; das Token kannst du jederzeit ersetzen.",
  "atlassianConnectors.verify.busy.label": "Server ist ausgelastet",
  "atlassianConnectors.verify.busy.copy":
    "Der Server hat um Geduld gebeten oder selbst einen Fehler gemeldet, deshalb wurde die Verbindung nicht geprüft. Nichts wurde geändert. Prüfe in einem Moment noch einmal.",
  "atlassianConnectors.verify.forbidden.label": "Zugriff verweigert",
  "atlassianConnectors.verify.forbidden.copy":
    "Atlassian hat den Zugriff verweigert. Prüfe die Kontoberechtigungen sowie Einschränkungen der Website oder Lizenz. Prüfe die Verbindung danach erneut. Fehlen dem Token die Rechte, ersetze es.",
  "atlassianConnectors.verify.unreachable.label": "Website nicht erreichbar",
  "atlassianConnectors.verify.unreachable.copy":
    "Die Basis-URL konnte nicht erreicht werden. Prüfe URL und Netzwerk und versuche es erneut.",
  "atlassianConnectors.verify.timeout.label": "Zeitüberschreitung der Verbindung",
  "atlassianConnectors.verify.timeout.copy":
    "Die Website hat nicht rechtzeitig geantwortet. Versuche es gleich erneut.",
  "atlassianConnectors.verify.redirect-refused.label": "Weiterleitung abgelehnt",
  "atlassianConnectors.verify.redirect-refused.copy":
    "Die Adresse leitet weiter, oft auf eine zwischengeschaltete Anmeldeseite. Gib die endgültige HTTPS-Adresse der Atlassian-Website ein, oder melde dich dort an und prüfe die Verbindung erneut.",
  "atlassianConnectors.verify.invalid-response.label": "Ungültige Atlassian-Antwort",
  "atlassianConnectors.verify.invalid-response.copy":
    "Die Adresse lieferte keine gültige Atlassian-JSON-Antwort. Prüfe die Adresse und das Anmelde-Gateway.",
  "atlassianConnectors.verify.unsupported-version.label": "Jira-Version nicht unterstützt",
  "atlassianConnectors.verify.unsupported-version.copy":
    "Keiko benötigt Jira Data Center ab Version 10.3.0. Jira meldet eine ältere oder nicht unterstützte Version oder widersprüchliche Versionsangaben. Aktualisiere Jira auf 10.3.0 oder neuer oder gib die Adresse einer unterstützten Instanz ein und verifiziere erneut.",
  "atlassianConnectors.verify.tls-failed.label": "Zertifikatsprüfung fehlgeschlagen",
  "atlassianConnectors.verify.tls-failed.copy":
    "Keiko vertraut diesem Zertifikat nicht. Prüfe Gültigkeit und Hostname. Setze bei einer privaten Zertifizierungsstelle KEIKO_CA_BUNDLE_PATH auf deren PEM-Datei, starte Keiko neu und verifiziere erneut. Schalte die Zertifikatsprüfung niemals ab.",
  "atlassianConnectors.scope.confluenceLabel": "Confluence-Bereichsschlüssel",
  "atlassianConnectors.scope.confluencePlaceholder": "z. B. ENG",
  "atlassianConnectors.scope.jiraLabel": "Jira-Projektschlüssel",
  "atlassianConnectors.scope.jiraPlaceholder": "z. B. PROJ",
  "atlassianConnectors.scope.addKey": "Schlüssel hinzufügen",
  "atlassianConnectors.scope.removeKey": "Schlüssel {key} entfernen",
  "atlassianConnectors.scope.keyHint": "Füge einzeln Schlüssel hinzu; bis zu {max} Schlüssel.",
  "atlassianConnectors.scope.jqlLabel": "JQL-Filter (optional)",
  "atlassianConnectors.scope.jqlPlaceholder": "z. B. updated >= -30d",
  "atlassianConnectors.scope.jqlHint":
    "JQL läuft mit deinen eigenen Atlassian-Berechtigungen und liefert nur für dich sichtbare Vorgänge.",
  "atlassianConnectors.scope.bounds": "Jeder Lauf synchronisiert höchstens {maxItems} Elemente.",
  "atlassianConnectors.scope.empty":
    "Füge vor dem Synchronisieren mindestens einen Schlüssel hinzu.",
  "atlassianConnectors.scope.invalidKey": "Dieser Schlüssel ist für diesen Anbieter ungültig.",
  "atlassianConnectors.scope.maxKeys": "Du kannst bis zu {max} Schlüssel hinzufügen.",
  "atlassianConnectors.scope.duplicateKey": "Dieser Schlüssel ist bereits hinzugefügt.",
  "atlassianConnectors.sync.start": "Sync starten",
  "atlassianConnectors.sync.starting": "Wird gestartet…",
  "atlassianConnectors.sync.cancel": "Sync abbrechen",
  "atlassianConnectors.sync.cancelling": "Wird abgebrochen…",
  "atlassianConnectors.sync.progressTitle": "Fortschritt",
  "atlassianConnectors.sync.progress.enumerated": "Erfasst",
  "atlassianConnectors.sync.progress.fetched": "Abgerufen",
  "atlassianConnectors.sync.progress.indexed": "Eingelesen",
  "atlassianConnectors.sync.progress.skipped": "Übersprungen",
  "atlassianConnectors.sync.progress.failed": "Fehlgeschlagen",
  "atlassianConnectors.sync.statusLabel": "Status",
  "atlassianConnectors.sync.status.pending": "Ausstehend",
  "atlassianConnectors.sync.status.running": "Läuft",
  "atlassianConnectors.sync.status.succeeded": "Erfolgreich",
  "atlassianConnectors.sync.status.partial": "Mit Problemen abgeschlossen",
  "atlassianConnectors.sync.status.failed": "Fehlgeschlagen",
  "atlassianConnectors.sync.status.cancelled": "Abgebrochen",
  "atlassianConnectors.sync.changesTitle": "Letzte Änderungsübersicht",
  "atlassianConnectors.sync.change.addedItems": "Hinzugefügt",
  "atlassianConnectors.sync.change.changedItems": "Geändert",
  "atlassianConnectors.sync.change.removedItems": "Entfernt",
  "atlassianConnectors.sync.change.unchangedItems": "Unverändert",
  "atlassianConnectors.sync.change.failedItems": "Fehlgeschlagen",
  "atlassianConnectors.sync.change.deniedItems": "Verweigert",
  "atlassianConnectors.sync.degradedTitle": "Einige Elemente konnten nicht synchronisiert werden",
  "atlassianConnectors.sync.reason.auth-unverified":
    "Jira konnte gerade nicht geprüft werden. Die Verbindung bleibt unverändert. Versuche es gleich noch einmal.",
  "atlassianConnectors.sync.reason.auth-failed":
    "Authentifizierung fehlgeschlagen. Prüfe die Connector-Anmeldeinformation erneut.",
  "atlassianConnectors.sync.reason.permission-denied":
    "Dem Konto fehlt die Berechtigung für einige Elemente. Erteile den Zugriff in Atlassian.",
  "atlassianConnectors.sync.reason.rate-limited":
    "Atlassian hat den Sync gedrosselt. Versuche es in Kürze erneut.",
  "atlassianConnectors.sync.reason.timeout":
    "Zeitüberschreitung beim Sync. Versuche es erneut oder grenze den Bereich ein.",
  "atlassianConnectors.sync.reason.unavailable":
    "Atlassian war vorübergehend nicht verfügbar. Versuche es später erneut.",
  "atlassianConnectors.sync.reason.scope-exceeded":
    "Der Bereich hat sein Limit überschritten. Reduziere die ausgewählten Schlüssel.",
  "atlassianConnectors.sync.reason.bounds-exceeded":
    "Der Lauf hat sein Größen- oder Zeitlimit erreicht. Grenze den Bereich ein und synchronisiere erneut.",
  "atlassianConnectors.sync.reason.cancelled": "Der Sync wurde vor dem Abschluss abgebrochen.",
  "atlassianConnectors.sync.reason.malformed-payload":
    "Einige Elemente lieferten unerwartete Daten und wurden übersprungen.",
  "atlassianConnectors.sync.reason.indexing-failed":
    "Ein Teil der Inhalte konnte nicht indexiert werden. Synchronisiere erneut. Bleibt es dabei, prüfe das Suchmodell in den Einstellungen.",
  "atlassianConnectors.sync.reason.search-model-change-open":
    "Starte den Sync erneut, sobald der Suchmodellwechsel beendet ist.",
  "atlassianConnectors.approvals.title": "Freigaben für Schreibaktionen",
  "atlassianConnectors.approvals.empty": "Keine Schreibaktionen warten auf Prüfung.",
  "atlassianConnectors.approvals.target": "Ziel",
  "atlassianConnectors.approvals.risk": "Risiko",
  "atlassianConnectors.approvals.disposition": "Einstufung",
  "atlassianConnectors.approvals.reason": "Grund",
  "atlassianConnectors.approvals.contentPreview": "Inhalt",
  "atlassianConnectors.approvals.contentPreviewUnavailable":
    "Der Inhalt dieser Aktion konnte nicht sicher angezeigt werden.",
  "atlassianConnectors.approvals.contentPreviewCharacterCount": "{count} Zeichen",
  "atlassianConnectors.approvals.approve": "Freigeben",
  "atlassianConnectors.approvals.approving": "Wird freigegeben…",
  "atlassianConnectors.approvals.reject": "Ablehnen",
  "atlassianConnectors.approvals.rejecting": "Wird abgelehnt…",
  "atlassianConnectors.approvals.rejected": "Abgelehnt. Die Aktion wurde nicht ausgeführt.",
  "atlassianConnectors.action.sync-space": "Confluence-Bereich synchronisieren",
  "atlassianConnectors.action.jira.projects": "Jira-Projekte lesen",
  "atlassianConnectors.action.jira.project": "Jira-Projekt lesen",
  "atlassianConnectors.action.jira.validate-project-key": "Jira-Projektschlüssel prüfen",
  "atlassianConnectors.action.jira.project-permissions": "Jira-Projektberechtigungen prüfen",
  "atlassianConnectors.action.jira.project-type": "Jira-Projekttyp lesen",
  "atlassianConnectors.action.jira.versions": "Jira-Projektversionen lesen",
  "atlassianConnectors.action.jira.version": "Jira-Version lesen",
  "atlassianConnectors.action.jira.components": "Jira-Projektkomponenten lesen",
  "atlassianConnectors.action.jira.component": "Jira-Komponente lesen",
  "atlassianConnectors.action.jira.get-comment": "Jira-Kommentar lesen",
  "atlassianConnectors.action.jira.dashboards": "Jira-Dashboards lesen",
  "atlassianConnectors.action.jira.dashboard": "Jira-Dashboard lesen",
  "atlassianConnectors.action.jira.filter-share-scope": "Jira-Filter-Standardfreigabe lesen",
  "atlassianConnectors.action.jira.filter-permissions": "Jira-Filter-Freigabeeinträge lesen",
  "atlassianConnectors.action.jira.filter-permission": "Jira-Filter-Freigabeeintrag lesen",
  "atlassianConnectors.action.jira.link-types": "Jira-Verknüpfungstypen lesen",
  "atlassianConnectors.action.jira.issue-link": "Jira-Vorgangsverknüpfung lesen",
  "atlassianConnectors.action.jira.worklogs": "Jira-Arbeitsprotokolle lesen",
  "atlassianConnectors.action.jira.worklog": "Jira-Arbeitsprotokoll lesen",
  "atlassianConnectors.action.update-issue-comment": "Jira-Kommentar ändern",
  "atlassianConnectors.action.create-version": "Jira-Version erstellen",
  "atlassianConnectors.action.update-version": "Jira-Version aktualisieren",
  "atlassianConnectors.action.create-component": "Jira-Komponente erstellen",
  "atlassianConnectors.action.update-component": "Jira-Komponente aktualisieren",
  "atlassianConnectors.action.create-project": "Jira-Projekt erstellen",
  "atlassianConnectors.action.update-project": "Jira-Projekt aktualisieren",
  "atlassianConnectors.action.jira.boards": "Jira-Boards lesen",
  "atlassianConnectors.action.jira.filter": "Jira-Filter lesen",
  "atlassianConnectors.action.jira.favourite-filters": "Favorisierte Jira-Filter lesen",
  "atlassianConnectors.action.jira.board": "Jira-Board lesen",
  "atlassianConnectors.action.jira.board-configuration": "Jira-Board-Konfiguration lesen",
  "atlassianConnectors.action.jira.board-backlog": "Jira-Board-Backlog lesen",
  "atlassianConnectors.action.jira.board-issues": "Vorgänge des Jira-Boards lesen",
  "atlassianConnectors.action.jira.board-epics": "Epics des Jira-Boards lesen",
  "atlassianConnectors.action.jira.epic": "Jira-Epic lesen",
  "atlassianConnectors.action.jira.epic-issues": "Vorgänge des Jira-Epics lesen",
  "atlassianConnectors.action.jira.sprints": "Jira-Sprints lesen",
  "atlassianConnectors.action.jira.sprint": "Jira-Sprint lesen",
  "atlassianConnectors.action.jira.sprint-issues": "Vorgänge des Jira-Sprints lesen",
  "atlassianConnectors.action.create-board": "Jira-Board erstellen",
  "atlassianConnectors.action.create-sprint": "Jira-Sprint erstellen",
  "atlassianConnectors.action.update-sprint": "Jira-Sprint aktualisieren",
  "atlassianConnectors.action.move-issues-to-sprint": "Vorgänge einem Jira-Sprint zuordnen",
  "atlassianConnectors.action.move-issues-to-backlog": "Vorgänge ins Jira-Backlog verschieben",
  "atlassianConnectors.action.update-epic": "Jira-Epic aktualisieren",
  "atlassianConnectors.action.move-issues-to-epic": "Vorgänge einem Jira-Epic zuordnen",
  "atlassianConnectors.action.jira.issue-types": "Jira-Vorgangstypen lesen",
  "atlassianConnectors.action.jira.create-fields": "Jira-Erstellungsfelder lesen",
  "atlassianConnectors.action.jira.edit-fields": "Jira-Bearbeitungsfelder lesen",
  "atlassianConnectors.action.jira.search": "Jira-Vorgänge suchen",
  "atlassianConnectors.action.jira.issue": "Jira-Vorgang lesen",
  "atlassianConnectors.action.jira.comments": "Jira-Kommentare lesen",
  "atlassianConnectors.action.jira.transitions": "Jira-Statusübergänge lesen",
  "atlassianConnectors.action.jira.assignable-users": "Zuweisbare Jira-Benutzer suchen",
  "atlassianConnectors.action.jira.report":
    "Jira-Fortschritts-, Konformitäts- und Abdeckungsbericht berechnen",
  "atlassianConnectors.action.jira.draft-stage": "Teil eines Jira-Backlog-Entwurfs vorbereiten",
  "atlassianConnectors.action.jira.draft-batch": "Jira-Vorgänge aus Anforderungen entwerfen",
  "chat.jira.report.estimateField": "Schätzfeld: {name}",
  "chat.jira.report.estimateUnavailable": "Schätzung nicht verfügbar: {reason}",
  "chat.jira.report.estimateReason.project-not-specified": "kein Projekt angegeben",
  "chat.jira.report.estimateReason.field-not-found":
    "auf den Boards oder Masken des Projekts ist kein Schätzfeld konfiguriert",
  "chat.jira.report.estimateReason.ambiguous-field":
    "das Projekt hat widersprüchliche Schätzfelder",
  "chat.jira.report.estimateReason.metadata-unavailable":
    "die Schätzkonfiguration des Projekts konnte nicht gelesen werden",
  "chat.jira.report.figures":
    "Keiko berechnet die Zahlen aus den gelesenen Jira-Daten, nicht das Modell.",
  "chat.jira.report.reading": "Jira wird gelesen: {read} von {total} Vorgängen",
  "chat.jira.report.readingUnknown": "Jira wird gelesen: {read} Vorgänge",
  "chat.jira.report.complete": "Vollständig: {read} Vorgänge gelesen",
  "chat.jira.report.incomplete":
    "Unvollständig ({reason}): {read} von {total} Vorgängen gelesen. Die Zahlen beschreiben nur die gelesenen Vorgänge.",
  "chat.jira.report.incompleteUnknown":
    "Unvollständig ({reason}): {read} Vorgänge gelesen; die Gesamtzahl ist unbekannt. Die Zahlen beschreiben nur die gelesenen Vorgänge.",
  "chat.jira.report.reason.read-failed": "Jira konnte nicht weiter gelesen werden",
  "chat.jira.report.reason.scope-changed": "die Vorgänge haben sich während des Lesens geändert",
  "chat.jira.report.reason.memory-budget": "Speichergrenze erreicht",
  "chat.jira.report.reason.template-unreadable":
    "die Vorlagenbibliothek konnte nicht gelesen werden",
  "chat.jira.report.reason.issue-too-large": "ein Vorgang ist zu groß zum Lesen",
  "chat.jira.report.issues": "Vorgänge",
  "chat.jira.report.todo": "Offen",
  "chat.jira.report.inProgress": "In Arbeit",
  "chat.jira.report.done": "Erledigt",
  "chat.jira.report.donePercent": "{percent} % erledigt",
  "chat.jira.report.compliance":
    "{issues} von {checked} Vorgängen weichen ab ({count} Abweichungen)",
  "chat.jira.report.templateNone":
    "Kein Vorgang wurde gegen eine Vorlage geprüft: Für {types} gibt es keine Vorlage.",
  "chat.jira.report.templatePartial":
    "{checked} von {total} Vorgängen wurden gegen eine Vorlage geprüft, {without} nicht: Für {types} gibt es keine Vorlage.",
  "chat.jira.report.templateNoneUnnamed": "Kein Vorgang wurde gegen eine Vorlage geprüft.",
  "chat.jira.report.templatePartialUnnamed":
    "{checked} von {total} Vorgängen wurden gegen eine Vorlage geprüft, {without} nicht.",
  "chat.jira.report.requiredFieldsPartial":
    "Pflichtfelder wurden nur für einen Teil der Vorgangstypen geprüft.",
  "chat.jira.report.requiredFieldsUnavailable": "Pflichtfelder konnten nicht geprüft werden.",
  "chat.jira.report.requiredFieldsClean":
    "Pflichtfelder: {judged} Vorgänge geprüft, keine Abweichung.",
  "chat.jira.report.coverage":
    "{epics} Epics ohne Inhalt, {orphans} Vorgänge ohne Epic oder übergeordneten Vorgang",
  "chat.jira.report.coverageUnobserved":
    "Epics ohne Inhalt lassen sich für diesen Umfang nicht bestimmen, {orphans} Vorgänge ohne Epic oder übergeordneten Vorgang",
  "chat.jira.report.parentUnverified":
    "Die Epic-Zugehörigkeit stammt aus einem benutzerdefinierten Feld, dessen Rolle Jira nicht angibt.",
  "chat.jira.report.exportMarkdown": "Markdown exportieren",
  "chat.jira.report.effort.open": "Offene Schätzung",
  "chat.jira.report.effort.remaining": "Restaufwand",
  "chat.jira.report.effort.unestimated": "Offen ohne Schätzung",
  "chat.jira.report.effort.perSprint": "Erledigt je Sprint",
  "chat.jira.report.effort.personDays": "{value} PT",
  "chat.jira.report.effort.hours": "{value} Std.",
  "chat.jira.report.effort.dayLength":
    "1 Personentag = {hours} Stunden (Einstellung der Zeiterfassung in Jira).",
  "chat.jira.report.effort.hoursOnly":
    "Jira hat keine Arbeitsstunden je Tag genannt, deshalb sind das Stunden und keine Personentage.",
  "chat.jira.report.exportCsv": "CSV exportieren",
  "chat.jira.report.exportFailed":
    "Der Bericht konnte nicht exportiert werden. Führe ihn erneut aus, um ihn zu exportieren.",
  "atlassianConnectors.action.assign-issue": "Jira-Vorgang zuweisen",
  "atlassianConnectors.action.sync-project": "Jira-Projekt synchronisieren",
  "atlassianConnectors.action.search-issues-live": "Jira-Livesuche",
  "atlassianConnectors.action.create-issue": "Jira-Vorgang erstellen",
  "atlassianConnectors.action.update-issue-fields": "Jira-Vorgangsfelder aktualisieren",
  "atlassianConnectors.action.transition-issue": "Jira-Vorgang überführen",
  "atlassianConnectors.action.add-issue-comment": "Jira-Kommentar hinzufügen",
  "atlassianConnectors.action.create-page": "Confluence-Seite erstellen",
  "atlassianConnectors.action.update-page": "Confluence-Seite aktualisieren",
  "atlassianConnectors.action.add-page-comment": "Confluence-Kommentar hinzufügen",
  "atlassianConnectors.risk.low": "Niedrig",
  "atlassianConnectors.risk.medium": "Mittel",
  "atlassianConnectors.risk.high": "Hoch",
  "atlassianConnectors.risk.critical": "Kritisch",
  "atlassianConnectors.disposition.allowed": "Erlaubt",
  "atlassianConnectors.disposition.review-required": "Prüfung erforderlich",
  "atlassianConnectors.disposition.denied": "Verweigert",
  "atlassianConnectors.reviewReason.mode-approval-required":
    "Dieser Modus erfordert eine Freigabe, bevor die Aktion ausgeführt wird.",
  "atlassianConnectors.reviewReason.deterministic-risk-approval-required":
    "Diese risikoreiche Aktion erfordert immer eine Freigabe.",
  "atlassianConnectors.result.unconfirmedTitle": "Änderung nicht bestätigt",
  "atlassianConnectors.result.unconfirmed":
    "Confluence hat die Anfrage angenommen. Prüfe zuerst die Seite, bevor du es erneut versuchst.",
  "atlassianConnectors.result.succeededTitle": "Abgeschlossen",
  "atlassianConnectors.result.succeeded": "Die Aktion wurde erfolgreich abgeschlossen.",
  "atlassianConnectors.result.succeededTarget": "Ergebnis: {target}",
  "atlassianConnectors.result.failedTitle": "Aktion fehlgeschlagen",
  "atlassianConnectors.result.reason.auth-failed": "Authentifizierung fehlgeschlagen.",
  "atlassianConnectors.result.reason.auth-unverified":
    "Jira konnte gerade nicht geprüft werden. Die Verbindung bleibt unverändert. Versuche es gleich noch einmal.",
  "atlassianConnectors.live.compatibilityMissing":
    "Für diesen Jira Pod sind noch keine Kompatibilitätsangaben gespeichert. Verifiziere die Verbindung erneut, um sie zu erhalten; es wird keine Berechtigung hinzugefügt.",
  "atlassianConnectors.result.reason.permission-denied": "Berechtigung verweigert.",
  "atlassianConnectors.result.reason.not-found": "Das Ziel existiert nicht mehr.",
  "atlassianConnectors.result.reason.rate-limited": "Atlassian hat die Anfrage gedrosselt.",
  "atlassianConnectors.result.reason.timeout": "Zeitüberschreitung der Anfrage.",
  "atlassianConnectors.result.reason.effect-denied":
    "Die lokale Autorität erlaubt diese Anfrage nicht mehr. Vor einer weiteren Anfrage die erlaubten Connector-Scopes und den gespeicherten Ausgang prüfen.",
  "atlassianConnectors.result.reason.cancelled":
    "Die Anfrage wurde abgebrochen. Vor einer weiteren Anfrage den gespeicherten Ausgang prüfen; ein Abbruch macht eine bestätigte Änderung nicht rückgängig.",
  "atlassianConnectors.result.reason.unavailable": "Atlassian war vorübergehend nicht verfügbar.",
  "atlassianConnectors.result.reason.malformed-payload":
    "Die Anfrage konnte nicht verarbeitet werden.",
  "atlassianConnectors.result.reason.bounds-exceeded":
    "Die Anfrage hat ihr Größenlimit überschritten.",
  "atlassianConnectors.result.reason.conflict":
    "Das Ziel hat sich seit dem Lesen geändert. Neu laden und erneut versuchen.",
  "atlassianConnectors.result.reason.invalid-transition":
    "Diese Überführung ist für diesen Vorgang nicht verfügbar.",
  "atlassianConnectors.result.reason.field-validation":
    "Atlassian hat einen oder mehrere Feldwerte abgelehnt.",
  "atlassianConnectors.denied.title": "Aktion verweigert",
  "atlassianConnectors.denied.reason.authority-invalid":
    "Die Autorisierung für diese Aktion ist nicht mehr gültig.",
  "atlassianConnectors.denied.reason.authority-expired":
    "Die Autorisierung für diese Aktion ist abgelaufen.",
  "atlassianConnectors.denied.reason.authority-budget-exceeded":
    "Das Autorisierungsbudget für diese Aktion ist aufgebraucht.",
  "atlassianConnectors.denied.reason.authority-revoked":
    "Die Autorisierung für diese Aktion wurde während der Ausführung widerrufen.",
  "atlassianConnectors.denied.reason.connector-access-denied":
    "Connector-Zugriff ist für diese Aktion nicht zulässig.",
  "atlassianConnectors.denied.reason.connector-write-denied":
    "Connector-Schreibzugriff ist für diese Aktion nicht zulässig.",
  "atlassianConnectors.denied.reason.generic":
    "Diese Aktion wurde durch die Richtlinie verweigert.",
  "managedLanguage.title": "Sprachintelligenz",
  "managedLanguage.description":
    "Verwalte Workspace-Sprachserver, ausgehandelte Funktionen, Zustand und Neustartstatus.",
  "managedLanguage.noWorkspace":
    "Wähle einen Workspace aus, um die Sprachintelligenz zu verwalten.",
  "managedLanguage.loading": "Sprachintelligenz wird geladen...",
  "managedLanguage.loadFailed": "Die Sprachintelligenz konnte nicht geladen werden.",
  "managedLanguage.retry": "Erneut versuchen",
  "managedLanguage.retryIntent": "Angeforderte Änderung erneut versuchen",
  "managedLanguage.conflict":
    "Der Workspace wurde auf dem Server geändert. Der aktuelle Zustand wurde neu geladen; deine angeforderte Änderung kann erneut versucht werden.",
  "managedLanguage.mutationFailed":
    "Die angeforderte Änderung wurde nicht angewendet. Der Serverzustand bleibt maßgeblich.",
  "managedLanguage.applying": "Workspace-Sprachänderung wird angewendet...",
  "managedLanguage.enabled": "{language} aktivieren",
  "managedLanguage.disabled": "{language} deaktivieren",
  "managedLanguage.restart": "{language} neu starten",
  "managedLanguage.reset": "{language} zurücksetzen",
  "managedLanguage.confirmTitle": "Unterbrechende Sprachänderung bestätigen",
  "managedLanguage.confirmBody":
    "{action} kann Sprachfunktionen für geöffnete Dateien in diesem Workspace unterbrechen.",
  "managedLanguage.confirm": "{action} bestätigen",
  "managedLanguage.cancel": "Abbrechen",
  "managedLanguage.actionEnable": "Aktivieren",
  "managedLanguage.actionDisable": "Deaktivieren",
  "managedLanguage.actionRestart": "Neustart",
  "managedLanguage.actionReset": "Zurücksetzen",
  "managedLanguage.stateDisabled": "Deaktiviert",
  "managedLanguage.stateDisabledByPolicy": "Durch Richtlinie deaktiviert",
  "managedLanguage.stateNotProvisioned": "Nicht bereitgestellt",
  "managedLanguage.stateAvailable": "Verfügbar",
  "managedLanguage.stateStarting": "Wird gestartet",
  "managedLanguage.stateActive": "Aktiv",
  "managedLanguage.stateDegraded": "Eingeschränkt",
  "managedLanguage.stateUnhealthy": "Fehlerhaft",
  "managedLanguage.stateRestartRequired": "Neustart erforderlich",
  "managedLanguage.languagePython": "Python",
  "managedLanguage.languageGo": "Go",
  "managedLanguage.languageShell": "Shell",
  "managedLanguage.languageJava": "Java",
  "managedLanguage.languageRust": "Rust",
  "managedLanguage.capabilities": "Ausgehandelte Funktionen",
  "managedLanguage.noCapabilities": "Es wurden keine ausführbaren Funktionen ausgehandelt.",
  "managedLanguage.moreCapabilities": "{count} weitere Funktionen",
  "managedLanguage.health": "Laufzeitzustand",
  "managedLanguage.healthSummary":
    "{status}; {success} erfolgreiche Anfragen; {failures} Fehler; maximale Latenz {latency} ms.",
  "managedLanguage.healthUnavailable": "Es ist noch kein Laufzeitzustand verfügbar.",
  "managedLanguage.configuration": "Laufzeiteinstellungen",
  "managedLanguage.configured": "Konfiguriert",
  "managedLanguage.notConfigured": "Regulierte Standardwerte werden verwendet",
  "managedLanguage.source": "Einstellungsquelle: {source}",
  "managedLanguage.sourceWorkspace": "Workspace",
  "managedLanguage.sourceOperatorProvisioning": "Operator-Bereitstellung",
  "managedLanguage.sourceBuiltInDefault": "integrierter Standard",
  "managedLanguage.providerConfigurationSource": "Erkannte Projektkonfiguration: {source}",
  "managedLanguage.restartImpact": "Neustartauswirkung: {fields}",
  "managedLanguage.restartRuntime": "Laufzeit",
  "managedLanguage.restartSettings": "Einstellungen",
  "managedLanguage.pythonSettings":
    "Typprüfung: {mode}; Interpreter: {interpreter}; virtuelle Umgebung: {venv}; Reihenfolge: {precedence}; zusätzliche Workspace-Pfade: {count}.",
  "managedLanguage.goSettings":
    "Statische Analyse: {staticcheck}; Build-Tags: {count}; Ziel: {target}.",
  "managedLanguage.shellSettings":
    "Dialekt: {dialect}; ShellCheck: {shellcheck}; Schweregrad: {severity}; Ausschlüsse: {exclusions}; Workspace-Quellpfade: {paths}.",
  "managedLanguage.javaSettings": "Java-Quelle {source}, Ziel {target}; Projektwurzeln: {count}.",
  "managedLanguage.rustSettings": "Features: {count}; Ziel: {target}; Cargo-Metadaten: {metadata}.",
  "managedLanguage.valueEnabled": "aktiviert",
  "managedLanguage.valueDisabled": "deaktiviert",
  "managedLanguage.valueDefault": "Standard",
  "managedLanguage.editTypeChecking": "Typprüfungsmodus",
  "managedLanguage.typeCheckingBasic": "Einfach",
  "managedLanguage.typeCheckingStandard": "Standard",
  "managedLanguage.typeCheckingStrict": "Streng",
  "managedLanguage.editStaticcheck": "Statische Analyse aktivieren",
  "managedLanguage.editDialect": "Shell-Dialekt",
  "managedLanguage.editJavaSource": "Java-Quelllevel",
  "managedLanguage.editJavaTarget": "Java-Ziellevel",
  "managedLanguage.editRustTarget": "Rust-Ziel-Tripel",
  "managedLanguage.saveSettings": "Einstellungen speichern",
  "managedLanguage.unsaved": "Ungespeicherte Workspace-Einstellungen",
  "managedLanguage.invalidTarget":
    "Verwende ein leeres Ziel oder ein Ziel-Tripel nur aus Buchstaben, Ziffern, Punkten, Unterstrichen und Bindestrichen.",
  "managedLanguage.invalidJavaLevels":
    "Das Java-Quelllevel darf nicht neuer als das Ziellevel sein.",
  "managedLanguage.guidancePolicy":
    "Eine Operator-Richtlinie verhindert die Aktivierung. Dieser Bildschirm sendet keine Änderung.",
  "managedLanguage.guidanceProvisioning":
    "Stelle den freigegebenen Sprachserver außerhalb des Workspace bereit und aktualisiere danach den Status.",
  "managedLanguage.guidanceUnavailable":
    "Die Spracheinstellungen sind vorübergehend nicht verfügbar und bleiben deaktiviert.",
  "managedLanguage.reasonProductUnsupported":
    "Diese Sprache wird von diesem Keiko-Build nicht unterstützt.",
  "managedLanguage.reasonPolicyDenied":
    "Die Bereitstellungsrichtlinie hat die Aktivierung abgelehnt.",
  "managedLanguage.reasonWorkspaceUntrusted":
    "Der eingeschränkte Modus verhindert, dass dieser Workspace verwaltete Sprachserver startet.",
  "managedLanguage.reasonLegacyDisabled":
    "Die Kompatibilitäts-Umgebungsrichtlinie hat diesen Provider deaktiviert.",
  "managedLanguage.reasonNotProvisioned": "Der freigegebene Sprachserver ist nicht bereitgestellt.",
  "managedLanguage.reasonWorkspaceDisabled": "Dieser Workspace hat den Provider deaktiviert.",
  "managedLanguage.reasonWorkspaceUnset": "Dieser Workspace hat den Provider nicht aktiviert.",
  "managedLanguage.reasonAvailable": "Der Provider ist bereitgestellt und kann aktiviert werden.",
  "managedLanguage.reasonStarting": "Der Server startet und handelt Funktionen aus.",
  "managedLanguage.reasonCapabilityMissing":
    "Eine erforderliche Live-Funktion wurde nicht ausgehandelt.",
  "managedLanguage.reasonHealthUnknown": "Der Laufzeitzustand wurde noch nicht ermittelt.",
  "managedLanguage.reasonDegraded": "Die Laufzeit meldet eingeschränkten Betrieb.",
  "managedLanguage.reasonUnhealthy": "Die Laufzeit ist fehlerhaft.",
  "managedLanguage.reasonRestartRequired":
    "Geänderte Laufzeiteinstellungen erfordern einen kontrollierten Neustart.",
  "managedLanguage.reasonActive": "Der Server ist mit ausgehandelten Funktionen aktiv.",
  "managedLanguage.reasonStateUnavailable":
    "Servereigene Einstellungen konnten nicht sicher gelesen werden.",
  "managedLanguage.reasonInvalid": "Der Server hat einen ungültigen Zustand abgelehnt.",
  "managedLanguage.announcedApplied": "{action} für {language} abgeschlossen.",
  "filesWidget.error.enterName": "Gib einen Namen ein.",
  "filesWidget.error.reservedName": "Dieser Name ist reserviert.",
  "filesWidget.error.nameContainsSlash": "Ein Name darf keinen Schrägstrich enthalten.",
  "filesWidget.error.unableToReadFolder": "Dieser Ordner kann nicht gelesen werden.",
  "filesWidget.gitStatus.loading": "Git-Status wird geladen",
  "filesWidget.gitStatus.unavailable": "Git-Status nicht verfügbar",
  "filesWidget.gitStatus.unsafe": "Git unsicher",
  "filesWidget.gitStatus.repoUnavailable": "Git nicht verfügbar",
  "filesWidget.gitStatus.detachedHead": "losgelöster HEAD",
  "filesWidget.gitStatus.unknownBranch": "unbekannter Branch",
  "filesWidget.gitStatus.clean": "Git {branch} sauber",
  "filesWidget.gitStatus.changedOne": "Git {branch} {count} geänderte Datei",
  "filesWidget.gitStatus.changedMany": "Git {branch} {count} geänderte Dateien",
  "filesWidget.tree.renameAriaLabel": "{name} umbenennen",
  "filesWidget.tree.unreadableLinkReason":
    "Dieser Link kann von diesem Ordner aus nicht geöffnet werden.",
  "filesWidget.tree.collapseFolder": "Ordner einklappen: {name}",
  "filesWidget.tree.expandFolder": "Ordner ausklappen: {name}",
  "filesWidget.tree.symlinkBadge": "Link",
  "filesWidget.tree.viewGitDiff": "Git-Diff für {path} anzeigen",
  "filesWidget.tree.label": "Dateien",
  "filesWidget.tree.newFolderName": "Name des neuen Ordners",
  "filesWidget.tree.newFileName": "Name der neuen Datei",
  "filesWidget.directory.loading": "Lädt…",
  "filesWidget.directory.noRootPrompt":
    "Es ist noch kein Ordner geöffnet. Gib oben einen Ordnerpfad ein und klicke auf Öffnen.",
  "filesWidget.directory.noProjectAvailable": "Es ist kein registriertes Projekt verfügbar.",
  "filesWidget.directory.retry": "Erneut versuchen",
  "filesWidget.directory.truncated":
    "Es werden nur die ersten {count} Einträge angezeigt — dieser Ordner enthält weitere.",
  "filesWidget.directory.showMore": "{count} weitere Einträge anzeigen",
  "filesWidget.directory.empty": "Leerer Ordner.",
  "filesWidget.diff.langLabel": "Git-Diff",
  "filesWidget.diff.close": "Diff schließen",
  "filesWidget.diff.loading": "Diff wird geladen…",
  "filesWidget.diff.truncated": "Diff bei {size} abgeschnitten.",
  "filesWidget.diff.regionLabel": "Git-Diff: {path}",
  "filesWidget.diff.empty": "Kein Diff verfügbar.",
  "filesWidget.navigation.back": "Zum vorherigen Ordner",
  "filesWidget.navigation.forward": "Zum nächsten Ordner",
  "filesWidget.navigation.root": "Zum Projektordner zurückkehren",
  "filesWidget.navigation.currentPath": "Aktueller Ordnerpfad",
  "filesWidget.rootBar.label": "Stammordner",
  "filesWidget.rootBar.openParent": "Übergeordneten Ordner öffnen",
  "filesWidget.rootBar.pathLabel": "Ordnerpfad — beliebigen Ordner auf diesem Computer öffnen",
  "filesWidget.rootBar.pathPlaceholder": "/pfad/zu/einem/ordner",
  "filesWidget.rootBar.openFolderTitle": "Diesen Ordner öffnen",
  "filesWidget.rootBar.open": "Öffnen",
  "filesWidget.gitDelivery.open": "Git öffnen",
  "filesWidget.refresh": "Ordner aktualisieren",
  "filesWidget.newFile": "Neue Datei",
  "filesWidget.newFolder": "Neuer Ordner",
  "filesWidget.menu.label": "Dateiaktionen",
  "filesWidget.menu.rename": "Umbenennen…",
  "filesWidget.menu.duplicate": "Duplizieren",
  "filesWidget.menu.delete": "Löschen…",
  "filesWidget.menu.newFile": "Neue Datei…",
  "filesWidget.menu.newFolder": "Neuer Ordner…",
  "filesWidget.deleteDialog.titleFolder": "Ordner löschen?",
  "filesWidget.deleteDialog.titleFile": "Datei löschen?",
  "filesWidget.deleteDialog.bodyFolder":
    "„{name}“ wird endgültig gelöscht, einschließlich des gesamten Inhalts. Dies kann nicht rückgängig gemacht werden.",
  "filesWidget.deleteDialog.bodyFile":
    "„{name}“ wird endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.",
  "filesWidget.deleteDialog.deleting": "Lösche…",
  "filesWidget.deleteDialog.delete": "Löschen",
  "filesWidget.deleteDialog.cancel": "Abbrechen",
  "filesWidget.multiRoot.label": "Arbeitsbereichswurzeln",
  "filesWidget.multiRoot.manage": "Arbeitsbereichswurzeln verwalten",
  "filesWidget.multiRoot.project": "Hinzuzufügendes Projekt",
  "filesWidget.multiRoot.chooseProject": "Registriertes Projekt auswählen",
  "filesWidget.multiRoot.add": "Wurzel hinzufügen",
  "filesWidget.multiRoot.focus": "Wurzel fokussieren: {name}",
  "filesWidget.multiRoot.focused": "Fokussiert",
  "filesWidget.multiRoot.focusedAria": "Fokussiert: Wurzel {name}",
  "filesWidget.multiRoot.focusAction": "Fokussieren",
  "filesWidget.multiRoot.moveUp": "Wurzel nach oben verschieben: {name}",
  "filesWidget.multiRoot.moveDown": "Wurzel nach unten verschieben: {name}",
  "filesWidget.multiRoot.remove": "Wurzel entfernen: {name}",
  "filesWidget.multiRoot.error":
    "Arbeitsbereichswurzeln konnten nicht aktualisiert werden. Bitte aktualisieren und erneut versuchen.",
  "pdfCitationPreviewWindow.page": "Seite {pageNumber}",
  "pdfCitationPreviewWindow.failure.sessionEnded.title": "Vorschau-Sitzung beendet",
  "pdfCitationPreviewWindow.failure.sessionEnded.message":
    "Diese verifizierte Vorschau-Sitzung ist nicht mehr aktiv. Öffne das Zitat erneut, um eine neue Vorschau zu erstellen.",
  "pdfCitationPreviewWindow.failure.rangeFailed.title": "Vorschaubereich fehlgeschlagen",
  "pdfCitationPreviewWindow.failure.rangeFailed.message":
    "Der PDF-Byte-Bereich konnte nicht geladen werden. Öffne das Zitat erneut, um eine neue Vorschau zu erstellen.",
  "pdfCitationPreviewWindow.failure.timedOut.title": "Zeitüberschreitung bei der Vorschau",
  "pdfCitationPreviewWindow.failure.timedOut.message":
    "Die verifizierte PDF-Vorschau wurde nicht rechtzeitig geladen. Versuche es noch einmal, dann lädt Keiko das Dokument neu.",
  "pdfCitationPreviewWindow.failure.changed.title": "Vorschau geändert",
  "pdfCitationPreviewWindow.failure.changedStatus.message":
    "Die verifizierte PDF-Quelle befindet sich nicht mehr im erwarteten Vorschauzustand. Öffne die Antwort erneut oder lies das Dokument neu ein. Danach kannst du die Vorschau wieder öffnen.",
  "pdfCitationPreviewWindow.failure.tooLarge.title": "Vorschau zu groß",
  "pdfCitationPreviewWindow.failure.tooLarge.message":
    "Das verifizierte PDF überschreitet die Größenbegrenzung für die passive Vorschau dieses Betrachters.",
  "pdfCitationPreviewWindow.failure.temporarilyUnavailable.title":
    "Vorschau vorübergehend nicht verfügbar",
  "pdfCitationPreviewWindow.failure.temporarilyUnavailable.message":
    "Keiko konnte das verifizierte PDF nicht sicher lesen. Versuche es noch einmal, dann lädt Keiko die Vorschau neu.",
  "pdfCitationPreviewWindow.failure.notReady.title": "Vorschau noch nicht bereit",
  "pdfCitationPreviewWindow.failure.notReady.message":
    "Keiko verifiziert die PDF-Quelle für die passive Vorschau noch. Versuche es in Kürze erneut.",
  "pdfCitationPreviewWindow.failure.sourceChanged.message":
    "Die verifizierten PDF-Bytes stimmen nicht mehr mit dem Zitat überein, das diese Vorschau geöffnet hat. Lies das Dokument neu ein und frage erneut.",
  "pdfCitationPreviewWindow.failure.sourceUnavailable.title": "Vorschauquelle nicht verfügbar",
  "pdfCitationPreviewWindow.failure.sourceUnavailable.message":
    "Die verifizierte PDF-Quelle ist für die passive Vorschau nicht mehr verfügbar. Suche die Datei oder binde das Quellstammverzeichnis neu ein.",
  "pdfCitationPreviewWindow.failure.blocked.title": "Vorschau blockiert",
  "pdfCitationPreviewWindow.failure.blocked.message":
    "Die verifizierte Quelle ist kein PDF mehr und kann im PDF-Betrachter nicht dargestellt werden.",
  "pdfCitationPreviewWindow.failure.generic.title": "Vorschau fehlgeschlagen",
  "pdfCitationPreviewWindow.failure.generic.message":
    "Keiko konnte die verifizierte PDF-Vorschau nicht laden. Versuche es noch einmal, dann lädt Keiko das Dokument neu.",
  "pdfCitationPreviewWindow.failure.reVerificationRequired.title":
    "Vorschau erfordert erneute Verifizierung",
  "pdfCitationPreviewWindow.failure.reVerificationRequired.message":
    "Dieser Betrachter wurde ohne aktive verifizierte Vorschau-Sitzung wiederhergestellt. Öffne das Zitat aus der Antwort erneut, um die Quelle zu verifizieren, bevor Keiko PDF-Bytes darstellt.",
  "pdfCitationPreviewWindow.documentLabelFallback": "PDF-Vorschau",
  "pdfCitationPreviewWindow.toolbar.ariaLabel": "PDF-Vorschausteuerung",
  "pdfCitationPreviewWindow.toolbar.previous": "Zurück",
  "pdfCitationPreviewWindow.toolbar.currentPage": "Aktuelle Seite",
  "pdfCitationPreviewWindow.toolbar.next": "Weiter",
  "pdfCitationPreviewWindow.toolbar.zoomOut": "Herauszoomen",
  "pdfCitationPreviewWindow.toolbar.zoomIn": "Hineinzoomen",
  "pdfCitationPreviewWindow.toolbar.fitWidth": "Breite anpassen",
  "pdfCitationPreviewWindow.action.reopenPreview": "Vorschau erneut öffnen",
  "pdfCitationPreviewWindow.action.retryPreview": "Vorschau erneut versuchen",
  "pdfCitationPreviewWindow.action.retryPage": "Seite erneut versuchen",
  "pdfCitationPreviewWindow.action.openingPreview": "Vorschau wird geöffnet…",
  "pdfCitationPreviewWindow.loading.rendering": "Verifizierte PDF-Vorschau wird gerendert…",
  "pdfCitationPreviewWindow.loading.opening": "Verifizierte PDF-Vorschau wird geöffnet…",
  "pdfCitationPreviewWindow.scrollRegionLabel": "{documentLabel} PDF-Vorschau",
  "gitClientWindow.changes.keikoHidden": "Ausgeblendete Keiko-Dateien: {count}",
  "gitClientWindow.changes.keikoAtLeast": "Mindestens {count} Keiko-Dateien ausgeblendet",
  "gitClientWindow.changes.keikoShown":
    "„Alle vormerken“ erfasst auch sichtbare Keiko-Dateien mit offenen Änderungen.",
  "gitClientWindow.changes.keikoDirectory":
    "Ein Ordner enthält ausgeblendete Keiko-Dateien. Zeige sie an, um den Ordner oder alle Dateien vorzumerken.",
  "gitClientWindow.changes.showKeiko": "Keiko-Dateien anzeigen",
  "gitClientWindow.changes.hideKeiko": "Keiko-Dateien ausblenden",
  "gitClientWindow.changes.noVisible": "Keine weiteren Änderungen sichtbar.",
  "gitClientWindow.changes.countOne": "{count} Änderung",
  "gitClientWindow.changes.countMany": "{count} Änderungen",
  "gitClientWindow.changes.stagedCount": "{count} vorgemerkt",
  "gitClientWindow.changes.stagingScopeHint":
    "Dateien über die Kontrollkästchen auswählen. Keiko verwendet für den Commit-Entwurf nur vorgemerkte Dateien.",
  "gitClientWindow.connect.stagedDraftHint":
    "Keiko zeigt eine Zusammenfassung der vorgemerkten Änderungen. Wähle Mit Keiko erzeugen für einen Entwurf der Commit-Nachricht.",
  "gitClientWindow.diff.regionAriaLabel": "Diff",
  "gitClientWindow.diff.scopeAriaLabel": "Diff-Bereich",
  "gitClientWindow.diff.scopeWorktree": "Arbeitsverzeichnis",
  "gitClientWindow.diff.scopeStaged": "Vorgemerkt",
  "gitClientWindow.diff.truncated":
    "Dieser Diff ist groß und wurde bei {bytes} Bytes oder {files} Dateien gekürzt.",
  "gitClientWindow.history.committed": "committete",
  "gitClientWindow.history.filesChangedOne": "{count} Datei geändert",
  "gitClientWindow.history.filesChangedMany": "{count} Dateien geändert",
  "gitClientWindow.changes.truncated": "Die Liste ist unvollständig. {shown} im Fenster.",
  "gitClientWindow.ui.currentBranchNote": "aktuell",
  "gitClientWindow.outcome.status.succeeded": "Erfolgreich",
  "gitClientWindow.outcome.status.blocked": "Blockiert",
  "gitClientWindow.outcome.status.approval-required": "Freigabe erforderlich",
  "gitClientWindow.outcome.status.failed": "Fehlgeschlagen",
  "gitClientWindow.outcome.status.recovery-required": "Wiederherstellung erforderlich",
  "gitClientWindow.outcome.action.stage": "Vormerken",
  "gitClientWindow.outcome.action.unstage": "Zurücknehmen",
  "gitClientWindow.outcome.action.commit": "Commit",
  "gitClientWindow.outcome.action.branch-create": "Branch anlegen",
  "gitClientWindow.outcome.action.branch-switch": "Branch wechseln",
  "gitClientWindow.outcome.code.reason": "Grund: {code}",
  "gitClientWindow.outcome.code.preflight": "Vorabprüfung: {code}",
  "gitClientWindow.outcome.code.approver": "Freigabe nötig durch: {code}",
  "gitClientWindow.outcome.code.error": "Fehler: {code}",
  "gitClientWindow.changes.stageFile": "{path} vormerken",
  "gitClientWindow.changes.unstageFile": "Vormerkung von {path} zurücknehmen",
  "gitClientWindow.changes.status.added": "hinzugefügt",
  "gitClientWindow.changes.status.copied": "kopiert",
  "gitClientWindow.changes.status.deleted": "gelöscht",
  "gitClientWindow.changes.status.modified": "geändert",
  "gitClientWindow.changes.status.renamed": "umbenannt",
  "gitClientWindow.changes.status.typeChanged": "Typ geändert",
  "gitClientWindow.changes.status.unmerged": "nicht zusammengeführt",
  "gitClientWindow.changes.status.conflicted": "mit Konflikt",
  "gitClientWindow.changes.status.untracked": "nicht verfolgt",
  "gitClientWindow.changes.status.changed": "geändert",
  "gitClientWindow.changes.status.other": "Status {code}",
  "gitClientWindow.changes.status.staged": "vorgemerkt: {staged}",
  "gitClientWindow.changes.status.stagedAndWorktree":
    "vorgemerkt: {staged}; Arbeitsverzeichnis: {worktree}",
  "gitClientWindow.sync.syncingButton": "Wird synchronisiert…",
  "gitClientWindow.sidebar.resizeAriaLabel": "Breite der Änderungsspalte anpassen",
  "gitClientWindow.toolbar.sync": "Synchronisierung",
  "gitClientWindow.sync.aheadSuffix": " ({count} voraus)",
  "gitClientWindow.sync.behindSuffix": " ({count} zurück)",
  "gitClientWindow.sync.outcome": "{label} in {seconds} s{delta}",
  "gitClientWindow.sync.blocked": "Blockiert: {reason}",
  "gitClientWindow.sync.unavailableLower": "Synchronisierung nicht verfügbar",
  "gitClientWindow.sync.redirected":
    "Deine Git-Einstellungen leiten dieses Remote um. Keiko verbindet sich mit {address}.",
  "gitClientWindow.sync.fetch": "Abrufen",
  "gitClientWindow.sync.pull": "Pullen",
  "gitClientWindow.sync.push": "Pushen",
  "gitClientWindow.sync.publishUpstream": "Upstream veröffentlichen",
  "gitClientWindow.sync.operationStatus": "{label}: {status}",
  "gitClientWindow.sync.unavailable": "Synchronisierung nicht verfügbar",
  "gitClientWindow.sync.result.succeeded": "erfolgreich",
  "gitClientWindow.sync.result.upToDate": "bereits aktuell",
  "gitClientWindow.sync.result.noRemote": "kein Remote konfiguriert",
  "gitClientWindow.sync.result.noUpstream": "kein Upstream-Branch konfiguriert",
  "gitClientWindow.sync.result.detachedHead": "HEAD ist abgekoppelt",
  "gitClientWindow.sync.result.dirtyWorktree": "lokale Änderungen würden überschrieben",
  "gitClientWindow.sync.result.ignoredFileOverwrite": "eine ignorierte Datei würde überschrieben",
  "gitClientWindow.sync.result.upstreamBranchMissing":
    "das Remote hat den Upstream-Branch nicht mehr (er wurde vielleicht gemergt und gelöscht)",
  "gitClientWindow.sync.result.notFastForward": "die Branches sind auseinandergelaufen",
  "gitClientWindow.sync.result.authFailed": "die Anmeldedaten wurden abgelehnt",
  "gitClientWindow.sync.result.untrustedHostKey": "der Host-Schlüssel ist nicht vertrauenswürdig",
  "gitClientWindow.sync.result.certificateNotTrusted":
    "dem Zertifikat des Servers wird nicht vertraut",
  "gitClientWindow.sync.result.remoteUnavailable": "das Remote war nicht erreichbar",
  "gitClientWindow.sync.result.timeout": "es wurde nicht rechtzeitig fertig",
  "gitClientWindow.sync.result.outputTruncated": "es wurde an der Ausgabegrenze gestoppt",
  "gitClientWindow.sync.result.gitMissing": "Git ist nicht verfügbar",
  "gitClientWindow.sync.result.unsafeRepository":
    "Git hat die Eigentümerschaft dieses Repositorys abgelehnt",
  "gitClientWindow.sync.result.gitError": "Git hat einen Fehler gemeldet",
  "gitClientWindow.sync.result.transferError":
    "Git hat einen Fehler gemeldet. Keiko übernimmt keinen Proxy, der nur im Repository steht. Falls du einen brauchst, lege ihn in den Benutzer- oder Systemeinstellungen von Git fest und versuche es erneut.",
  "gitClientWindow.sync.result.blockedByPolicy": "durch Richtlinie blockiert",
  "gitClientWindow.sync.result.approvalRequired": "Freigabe erforderlich",
  "gitClientWindow.sync.result.failed": "fehlgeschlagen",
  "gitClientWindow.sync.result.recoveryRequired": "Wiederherstellung erforderlich",
  "gitClientWindow.sync.rejectionSuffix": " — {reason}",
  "gitClientWindow.sync.hintSuffix": " {hint}",
  "gitClientWindow.sync.rejection.nonFastForward": "das Remote hat neuere Commits",
  "gitClientWindow.sync.rejection.fetchFirst": "das Remote hat neuere Commits",
  "gitClientWindow.sync.rejection.noUpstream": "kein Upstream-Branch konfiguriert",
  "gitClientWindow.sync.rejection.authFailed": "die Anmeldedaten wurden abgelehnt",
  "gitClientWindow.sync.rejection.githubConnectionRequired":
    "eine GitHub-Verbindung in den Knowledge Pods ist erforderlich",
  "gitClientWindow.sync.rejection.permissionDenied": "der Zugriff auf das Remote wurde verweigert",
  "gitClientWindow.sync.rejection.protectedRef": "der Ziel-Branch ist geschützt",
  "gitClientWindow.sync.rejection.certificateNotTrusted":
    "dem Zertifikat des Servers wird nicht vertraut",
  "gitClientWindow.sync.rejection.remoteUnavailable": "das Remote war nicht erreichbar",
  "gitClientWindow.sync.rejection.transportUnusable":
    "die Proxy- oder Zertifikatseinstellungen waren nicht nutzbar",
  "gitClientWindow.sync.rejection.signInWaiting":
    "Git hat noch auf deine Anmeldung gewartet. Bestätige das Systemfenster oder verbinde bei einem GitHub-Server diesen in Keiko",
  "gitClientWindow.sync.rejection.noAnswer":
    "die Antwort des Servers fehlt. Rufe den Stand ab, bevor du erneut pushst",
  "gitClientWindow.sync.rejection.unknown": "das Remote hat den Push abgelehnt",
  "gitClientWindow.sync.hint.retry": "Versuche es erneut.",
  "gitClientWindow.sync.hint.stageChanges": "Merke die Änderungen zuerst vor.",
  "gitClientWindow.sync.hint.configureUpstream": "Konfiguriere zuerst einen Upstream-Branch.",
  "gitClientWindow.sync.hint.configureSigning": "Konfiguriere zuerst die Commit-Signierung.",
  "gitClientWindow.sync.hint.resolveConflicts": "Pulle zuerst und löse den Unterschied auf.",
  "gitClientWindow.sync.hint.abortInProgress":
    "Beende den laufenden Vorgang zuerst oder brich ihn ab.",
  "gitClientWindow.sync.hint.requestApproval": "Fordere zuerst eine Freigabe an.",
  "gitClientWindow.sync.hint.adjustPolicyTarget":
    "Wähle einen Ziel-Branch, den die Richtlinie erlaubt.",
  "gitClientWindow.sync.hint.recoverViaStrategy":
    "Stelle zuerst das Arbeitsverzeichnis wieder her.",
  "gitClientWindow.sync.hint.waitForProvider": "Warte, bis der Anbieter verfügbar ist.",
  "gitClientWindow.panel.pullRequest": "Pull Request",
  "gitClientWindow.panel.merge": "Merge",
  "gitClientWindow.action.backToDiff": "Zurück zu Änderungen",
  "governedPullRequestCard.live.busy": "Der Pull Request wird bearbeitet.",
  "governedPullRequestCard.live.preview": "Die Vorschau ist fertig.",
  "governedPullRequestCard.description.failed.title": "Dieser Schritt hat nicht geklappt",
  "governedPullRequestCard.description.failed.body":
    "Deine Angaben sind noch da. Sieh dir die technischen Details an und versuche es dann erneut.",
  "governedPullRequestCard.description.heading": "Beschreibung",
  "governedPullRequestCard.description.regionAria": "Pull-Request-Beschreibung",
  "governedPullRequestCard.description.state.current": "Übernommen und bestätigt",
  "governedPullRequestCard.description.state.stale": "Veraltet — Vorschau aktualisieren",
  "governedPullRequestCard.description.state.partial": "Übernommen — teilweise generiert",
  "governedPullRequestCard.description.state.fallback": "Übernommen — ohne Modell generiert",
  "governedPullRequestCard.description.state.blocked": "Blockiert — nicht übernommen",
  "governedPullRequestCard.description.state.failed": "Fehlgeschlagen — nicht übernommen",
  "governedPullRequestCard.markReadyHint":
    "Um diesen Pull Request zur Review freizugeben, verwende „Bereit vorschlagen“ im Journey-Ergebnis der Coding Workbench — es bindet die exakte Revision und verifiziert sie vor der Ausführung erneut.",
  "governedPullRequestCard.description.previewCaption":
    "Vorschau — Repository-Vorlage und von Menschen verfasster Text außerhalb des verwalteten Bereichs bleiben erhalten",
  "governedPullRequestCard.description.field.repositoryAria":
    "Beschreibung Repository (Besitzer/Repo)",
  "governedPullRequestCard.description.field.prNumberAria": "Beschreibung Pull-Request-Nummer",
  "governedPullRequestCard.description.field.prNumberHint":
    "Gib die numerische Pull-Request-Nummer ein, zum Beispiel 1499.",
  "governedPullRequestCard.description.field.language": "Sprache",
  "governedPullRequestCard.description.field.languageAria": "Beschreibung Sprache",
  "governedPullRequestCard.description.action.status": "Status aktualisieren",
  "governedPullRequestCard.description.action.preview": "Beschreibung als Vorschau anzeigen",
  "governedPullRequestCard.description.action.approve": "Genehmigen",
  "governedPullRequestCard.description.action.apply": "Übernehmen",
  "governedPullRequestCard.description.refreshHint.stale":
    "Diese Vorschau ist veraltet — der Pull Request hat sich seit der Erstellung geändert. Vorschau erneut abrufen, bevor du genehmigst oder übernimmst.",
  "governedPullRequestCard.description.refreshHint.targetChanged":
    "Das Repository oder die Pull-Request-Nummer hat sich seit der letzten Vorschau geändert. Vorschau erneut abrufen, bevor du genehmigst oder übernimmst.",
  "gitClientWindow.ui.changesAndHistory": "Änderungen und Verlauf",
  "gitClientWindow.ui.resolveConflicts":
    "Löse die Konflikte oder brich den Vorgang in Git ab. Vormerken, Zurücknehmen, Commit-Vorschau, Entwurfserstellung, Commit und Sync sind bis dahin nicht verfügbar.",
  "gitClientWindow.ui.stageAll": "Alle vormerken",
  "gitClientWindow.ui.unstageAll": "Alle zurücknehmen",
  "gitClientWindow.ui.noChanges": "Keine Änderungen",
  "gitClientWindow.ui.changedFiles": "Geänderte Dateien",
  "gitClientWindow.ui.loadingChanges": "Änderungen werden geladen…",
  "gitClientWindow.ui.selectRepoForChanges": "Wähle ein Repository, um seine Änderungen zu sehen.",
  "gitClientWindow.ui.notGitRepo": "Dieser Ordner ist kein Git-Repository.",
  "gitClientWindow.ui.detachedHead":
    "Detached HEAD. Wechsle zu einem vorhandenen Branch oder erstelle einen Branch, bevor du committest oder synchronisierst.",
  "gitClientWindow.ui.detachedHeadAt":
    "Detached HEAD bei {commit}. Erstelle hier einen Branch, um deine Arbeit zu sichern, oder wechsle zu einem vorhandenen Branch, bevor du committest oder synchronisierst.",
  "gitClientWindow.ui.operation.merge":
    "Ein Merge läuft noch. Schließe ihn in einem Terminal ab oder brich ihn dort ab. Bis er beendet ist, committet Keiko nicht, wechselt keine Branches und legt keine an.",
  "gitClientWindow.ui.operation.rebase":
    "Ein Rebase läuft noch. Schließe ihn in einem Terminal ab oder brich ihn dort ab. Bis er beendet ist, committet Keiko nicht, wechselt keine Branches und legt keine an.",
  "gitClientWindow.ui.operation.cherry-pick":
    "Ein Cherry-Pick läuft noch. Schließe ihn in einem Terminal ab oder brich ihn dort ab. Bis er beendet ist, committet Keiko nicht, wechselt keine Branches und legt keine an.",
  "gitClientWindow.ui.operation.revert":
    "Ein Revert läuft noch. Schließe ihn in einem Terminal ab oder brich ihn dort ab. Bis er beendet ist, committet Keiko nicht, wechselt keine Branches und legt keine an.",
  "gitClientWindow.sync.detachedAt": "Detached HEAD bei {commit}",
  "gitClientWindow.sync.operationInProgress": "Unfertige Git-Operation",
  "gitClientWindow.ui.loadingRepos": "Repositories werden geladen…",
  "gitClientWindow.ui.noReposYet":
    "Noch keine Repositories. Verbinde oder klone eines, um zu beginnen.",
  "gitClientWindow.ui.noRepoConnected": "Kein Repository verbunden",
  "gitClientWindow.ui.connectHint":
    "Verbinde einen Ordner oder ein Repository, um Änderungen zu prüfen, Commits vorzubereiten und Pull Requests zu öffnen — alles in einem Fenster.",
  "gitClientWindow.ui.connectRepo": "Repository verbinden",
  "gitClientWindow.ui.cloneFromUrl": "Aus URL klonen",
  "gitClientWindow.ui.diff": "Diff",
  "gitClientWindow.ui.loadingDiff": "Diff wird geladen…",
  "gitClientWindow.ui.noDiff": "Kein Diff-Inhalt für diese Änderung.",
  "gitClientWindow.ui.noConflictDiff":
    "Diese Datei ist noch im Konflikt, aber es gibt keine Zeilen zu vergleichen: Die Datei gleicht deiner Fassung, eine Seite hat sie gelöscht, oder sie ist keine Textdatei. Behalte die Fassung, die du willst, und merke die Datei dann vor.",
  "gitClientWindow.ui.selectChange": "Wähle eine Änderung, um ihren Diff zu sehen.",
  "gitClientWindow.ui.loadingHistory": "Verlauf wird geladen…",
  "gitClientWindow.ui.historyAfterSelect":
    "Der Commit-Verlauf erscheint, sobald ein Repository ausgewählt ist.",
  "gitClientWindow.ui.historyUnavailable": "Für dieses Repository ist kein Verlauf verfügbar.",
  "gitClientWindow.ui.noCommits":
    "Noch keine Commits. Erstelle einen Commit, um den Verlauf zu beginnen.",
  "gitClientWindow.ui.commitHistory": "Commit-Verlauf",
  "gitClientWindow.ui.commit": "Commit",
  "gitClientWindow.ui.shortSha": "Kurz-SHA",
  "gitClientWindow.ui.parents": "Eltern-Commits",
  "gitClientWindow.ui.changedFilesCount": "Geänderte Dateien",
  "gitClientWindow.ui.refs": "Refs",
  "gitClientWindow.ui.none": "Keine",
  "gitClientWindow.ui.newBranch": "Neuer Branch",
  "gitClientWindow.ui.branchName": "Branch-Name",
  "gitClientWindow.ui.baseBranch": "Basis-Branch",
  "gitClientWindow.ui.current": "aktuell",
  "gitClientWindow.ui.checkBranchName":
    "Prüfe den Ausgangspunkt und gib einen gültigen Branchnamen ohne Leerzeichen oder zwei aufeinanderfolgende Punkte ein.",
  "gitClientWindow.ui.branchExists":
    "Ein Branch mit diesem Namen existiert bereits. Wähle einen anderen Namen.",
  "gitClientWindow.ui.branchHint":
    "Der Branch beginnt beim ausgewählten Basis-Branch. Commit-Hashes bleiben intern.",
  "gitClientWindow.ui.currentCommit": "Aktueller Commit {commit}",
  "gitClientWindow.ui.branchHintCommit":
    "Der Branch beginnt bei diesem Commit und behält die Arbeit darauf.",
  "gitClientWindow.ui.createBranch": "Branch erstellen",
  "gitClientWindow.ui.searchBranches": "Branches suchen",
  "gitClientWindow.ui.branches": "Branches",
  "gitClientWindow.ui.noMatchingBranches": "Keine passenden Branches.",
  "gitClientWindow.ui.openInEditor": "Im Editor öffnen",
  "gitClientWindow.ui.openFiles": "Dateien öffnen",
  "gitClientWindow.ui.selectRepository": "Repository auswählen",
  "gitClientWindow.ui.noBranch": "Kein Branch",
  "gitClientWindow.ui.loadingBranches": "Branches werden geladen",
  "gitClientWindow.ui.branchTrigger": "Branch: {branch}",
  "gitClientWindow.ui.repository": "Repository",
  "gitClientWindow.ui.currentBranch": "Aktueller Branch",
  "gitClientWindow.ui.boundWorkspace": "Aktiver Arbeitsbereich (gebunden)",
  "gitClientWindow.ui.repoToolbar": "Repository-Werkzeugleiste",
  "gitClientWindow.sync.sync": "Sync",
  "gitClientWindow.sync.branchChanged":
    "Die Git-Abfragen stimmen nicht überein. Prüfe mit „Erneut versuchen“ die Synchronisierung für den aktuellen Branch.",
  "gitClientWindow.sync.checking": "Synchronisierungsstatus wird geprüft.",
  "gitClientWindow.sync.selectRepo": "Wähle ein Repository zum Synchronisieren.",
  "gitClientWindow.sync.openRepo": "Öffne ein Git-Repository, bevor du synchronisierst.",
  "gitClientWindow.sync.detached": "Detached HEAD",
  "gitClientWindow.sync.switchBranch":
    "Wechsle zu einem Branch oder erstelle einen, bevor du synchronisierst.",
  "gitClientWindow.sync.conflicts": "Konflikte lösen",
  "gitClientWindow.sync.resolveConflicts":
    "Löse Konfliktdateien unter Änderungen, bevor du synchronisierst.",
  "gitClientWindow.sync.noBranch": "Kein Branch",
  "gitClientWindow.sync.createBranch":
    "Erstelle einen Branch oder wechsle zu einem, bevor du synchronisierst.",
  "gitClientWindow.sync.noRemote": "Kein Remote",
  "gitClientWindow.sync.addRemote":
    "Füge ein Git-Remote hinzu, bevor du fetchst, pullst oder pushst.",
  "gitClientWindow.sync.publish": "Upstream veröffentlichen",
  "gitClientWindow.sync.publishDesc":
    "Veröffentliche {branch} auf {remote} und richte das Upstream-Tracking ein.",
  "gitClientWindow.sync.divergedDesc":
    "Abgewichen: {ahead} voraus, {behind} zurück. Fetche den neuesten Stand und gleiche ihn dann mit Merge ab.",
  "gitClientWindow.sync.behindDesc":
    "{behind} hinter {ref}. Hole die Fast-Forward-Änderungen per Pull.",
  "gitClientWindow.sync.aheadDesc": "Dein Branch liegt vor {ref}. Prüfe den Push vor dem Senden.",
  "gitClientWindow.sync.upToDateDesc":
    "Auf dem Stand von {ref}. Fetch prüft auf Remote-Aktualisierungen.",
  "gitClientWindow.sync.mergeHint":
    "Nutze nach dem Fetch den Merge-Einstieg, um abgewichene Branches abzugleichen.",
  "governedDelivery.ui.prNumber": "Pull-Request-Nummer",
  "governedDelivery.ui.prNumberHint":
    "Gib die numerische Pull-Request-Nummer ein, zum Beispiel 1499.",
  "governedDelivery.ui.baseBranch": "Basis-Branch",
  "governedDelivery.ui.headBranch": "Head-Branch",
  "governedDelivery.ui.mergeTarget": "Merge-Ziel",
  "governedDelivery.ui.repository": "Repository (Eigentümer/Repo)",
  "governedDelivery.ui.mergeStrategy": "Merge-Strategie",
  "governedDelivery.ui.strategy": "Strategie",
  "governedDelivery.ui.strategySquash": "Squash und Merge",
  "governedDelivery.ui.strategyRebase": "Rebase und Merge",
  "governedDelivery.ui.strategyMergeCommit": "Merge-Commit erstellen",
  "governedDelivery.ui.strategyProviderDefault": "Standard des Anbieters",
  "governedDelivery.ui.strategyIneligible":
    "Du kannst „{strategy}“ für diesen Merge nicht verwenden. Wähle eine angebotene Strategie und öffne die Vorschau erneut.",
  "governedDelivery.ui.deleteBranch": "Head-Branch nach dem Merge löschen",
  "governedDelivery.ui.highRiskAria": "Bestätigung für Merge mit hohem Risiko",
  "governedDelivery.ui.highRisk": "Bestätigung bei hohem Risiko",
  "governedDelivery.ui.highRiskHint":
    "Dieser Merge ist per Richtlinie als hohes Risiko eingestuft. Bestätige ausdrücklich, bevor du mergst; der Server erzwingt weiterhin das Genehmigungstoken.",
  "governedDelivery.ui.mergePr": "Pull Request mergen",
  "governedDelivery.ui.mergeUnconfirmed":
    "GitHub hat den Merge angenommen. Aktualisiere den Pull Request mit der Vorschau, um seinen Status zu bestätigen.",
  "governedDelivery.ui.mergeOutcomeUnknown":
    "Keiko konnte nicht feststellen, ob GitHub den Pull Request gemergt hat. Prüfe seinen Status mit der Vorschau.",
  "governedDelivery.ui.selectProjectMerge": "Wähle ein Projekt, um einen Merge zu öffnen.",
  "governedDelivery.ui.draftState": "Entwurfsstatus",
  "governedDelivery.ui.noChange": "Keine Änderung",
  "governedDelivery.ui.toDraft": "In Entwurf umwandeln",
  "governedDelivery.ui.title": "Titel",
  "governedDelivery.ui.prTitle": "Pull-Request-Titel",
  "governedDelivery.ui.body": "Beschreibung",
  "governedDelivery.ui.prBody": "Pull-Request-Beschreibung",
  "governedDelivery.ui.openDraft": "Als Entwurf öffnen",
  "governedDelivery.ui.prMetadata": "Pull-Request-Metadaten",
  "governedDelivery.ui.metadata": "Metadaten",
  "governedDelivery.ui.selectProjectPr": "Wähle ein Projekt, um einen Pull Request zu öffnen.",
  "relationshipPanel.ui.lifecycleStatus": "Lebenszyklus-Status",
  "relationshipPanel.ui.currentState": "Aktueller Zustand",
  "relationshipPanel.ui.recentTransitions": "Letzte Übergänge",
  "relationshipPanel.ui.authorityStatus": "Berechtigungsstatus",
  "relationshipPanel.ui.auditHistory": "Audit-Verlauf",
  "relationshipPanel.ui.noAuditEventsForThis":
    "Für diese Beziehung gibt es noch keine Audit-Ereignisse.",
  "relationshipPanel.ui.loadMoreAuditEvents": "Weitere Audit-Ereignisse laden",
  "relationshipPanel.ui.loadMore": "Mehr laden",
  "relationshipPanel.ui.evidenceReferences": "Nachweisreferenzen",
  "relationshipPanel.ui.noEvidenceReferencesForThis":
    "Für diese Beziehung gibt es keine Nachweisreferenzen.",
  "relationshipPanel.ui.evidenceRun": "Nachweislauf",
  "relationshipPanel.ui.impactSummary": "Auswirkungsübersicht",
  "relationshipPanel.ui.forwardDependencies": "Abhängigkeiten (vorwärts)",
  "relationshipPanel.ui.reverseDependencies": "Abhängigkeiten (rückwärts)",
  "relationshipPanel.ui.hideImpact": "Auswirkungen ausblenden",
  "relationshipPanel.ui.viewImpact": "Auswirkungen anzeigen",
  "relationshipPanel.ui.denialReason": "Ablehnungsgrund",
  "relationshipPanel.ui.reconnectOnlyAvailableForBlocked":
    "Wieder verbinden — nur für blockierte Beziehungen verfügbar",
  "relationshipPanel.ui.archiveOnlyAvailableForActive":
    "Archivieren — nur für aktive Beziehungen verfügbar",
  "relationshipPanel.ui.revokeRelationship": "Beziehung widerrufen",
  "relationshipPanel.ui.viewImpactAnalysis": "Auswirkungsanalyse anzeigen",
  "relationshipPanel.ui.viewEvidenceReferences": "Nachweisreferenzen anzeigen",
  "relationshipPanel.ui.jumpToTheEvidenceReferences":
    "Zum Abschnitt der Nachweisreferenzen springen",
  "relationshipPanel.ui.viewEvidence": "Nachweise anzeigen",
  "relationshipPanel.ui.selectARelationshipFromThe":
    "Wähle eine Beziehung aus der Liste, um sie zu prüfen.",
  "relationshipPanel.ui.ifTheListIsEmpty":
    "Ist die Liste leer, erstelle über „+ Neue Beziehung“ in der Werkzeugleiste eine.",
  "relationshipPanel.ui.thisRelationshipIsNoLonger": "Diese Beziehung ist nicht mehr verfügbar.",
  "relationshipPanel.ui.itMayHaveBeenDeleted":
    "Sie wurde möglicherweise gelöscht, durch die Aufbewahrung entfernt oder hat in diesem Arbeitsbereich nie existiert.",
  "relationshipPanel.ui.clearFocus": "Fokus aufheben",
  "relationshipPanel.ui.relationshipDensity": "Beziehungsdichte",
  "relationshipPanel.ui.toggleFocusModeF": "Fokusmodus umschalten (F)",
  "relationshipPanel.ui.filterByTypePressTo": "Nach Typ filtern (/ drücken zum Fokussieren)",
  "relationshipDialog.ui.createRelationship": "Beziehung erstellen",
  "relationshipDialog.ui.createANewRelationshipBetween":
    "Erstelle eine neue Beziehung zwischen zwei Endpunkten des Arbeitsbereichs.",
  "relationshipDialog.ui.sourceKind": "Quelltyp",
  "relationshipDialog.ui.sourceEndpointKind": "Typ des Quellendpunkts",
  "relationshipDialog.ui.sourceId": "Quell-ID",
  "relationshipDialog.ui.sourceEndpointId": "ID des Quellendpunkts",
  "relationshipDialog.ui.targetKind": "Zieltyp",
  "relationshipDialog.ui.targetEndpointKind": "Typ des Zielendpunkts",
  "relationshipDialog.ui.targetId": "Ziel-ID",
  "relationshipDialog.ui.targetEndpointId": "ID des Zielendpunkts",
  "relationshipDialog.ui.relationshipSummary": "Beziehungsübersicht",
  "chatHistoryPanel.ui.chatHistory": "Chatverlauf",
  "chatHistoryPanel.ui.searchChatHistory": "Chatverlauf durchsuchen",
  "chatHistoryPanel.ui.conversationState": "Konversationsstatus",
  "chatHistoryPanel.ui.noConversations": "Keine Konversationen",
  "inspectorPanel.ui.activeWindow": "Aktives Fenster",
  "inspectorPanel.ui.noWindowFocused": "Kein Fenster fokussiert",
  "inspectorPanel.ui.openWindows": "Geöffnete Fenster",
  "searchResults.ui.workspaceSearchResults": "Suchergebnisse im Arbeitsbereich",
  "chatWindow.ui.whenMutedKeikoCannotHear":
    "Bei Stummschaltung kann Keiko dein Mikrofon nicht hören, bis du die Stummschaltung aufhebst.",
  "workflowHandoff.ui.workflowResultActions": "Aktionen für das Workflow-Ergebnis",
  "workflowHandoff.ui.openResult": "Ergebnis öffnen",
  "agentGate.ui.grantAppliesOnlyToThis": "Die Freigabe gilt nur für diese eingereihte Aktion.",
  "agentGate.ui.permissionScope": "Berechtigungsumfang",
  "figmaJson.ui.figmaJson": "Figma-JSON",
  "figmaJson.ui.copyJson": "JSON kopieren",
  "figmaJson.ui.loadingJson": "JSON wird geladen…",
  "figmaJson.ui.loadFailed": "Das JSON der ausgewählten Figma-Ansicht konnte nicht geladen werden.",
  "figmaJson.ui.missingReference": "Die Referenz zur Figma-JSON-Quelle fehlt.",
  "figmaImage.ui.imagePreviewIsUnavailable": "Die Bildvorschau ist nicht verfügbar.",
  "resourceLimits.ui.resourceLimitDecisions": "Entscheidungen zu Ressourcenlimits",
  "relationshipPanel.ui.referenceId": "Referenz-ID: {id}",
  "relationshipPanel.ui.evidenceRunReference": "Referenz des Nachweislaufs {runId}",
  "relationshipPanel.ui.hideImpactFor": "Auswirkungen für Beziehung {relationshipId} ausblenden",
  "relationshipPanel.ui.viewImpactFor": "Auswirkungen für Beziehung {relationshipId} anzeigen",
  "relationshipPanel.ui.deniedAt": "Abgelehnt am",
  "relationshipPanel.ui.focusModeOn": "Fokusmodus: an",
  "relationshipPanel.ui.focusModeOff": "Fokusmodus: aus",
  "voiceDialog.status.ready": "Der Sprachdialog ist bereit.",
  "voiceDialog.status.preparing": "Der Sprachdialog wird vorbereitet…",
  "voiceDialog.status.reconnecting": "Die Verbindung zum Sprachdialog wird wiederhergestellt…",
  "voiceDialog.status.listening": "Ich höre zu.",
  "voiceDialog.status.thinking": "Der Assistent denkt nach.",
  "voiceDialog.status.checking-sources": "Verbundene Quellen werden geprüft…",
  "voiceDialog.status.speaking": "Der Assistent spricht.",
  "voiceDialog.status.muted": "Das Mikrofon im Sprachdialog ist stummgeschaltet.",
  "voiceDialog.status.interrupted": "Sprachdialog unterbrochen.",
  "voiceDialog.status.error":
    "Der Sprachdialog konnte nicht fortgesetzt werden. Du kannst im Textchat weiterschreiben.",
  "voiceDialog.status.idle": "Der Sprachdialog ist bereit.",
  "voiceDialog.status.connecting": "Die Verbindung zum Sprachdialog wird hergestellt…",
  "voiceDialog.status.mute": "Mikrofon im Sprachdialog stummschalten",
  "voiceDialog.status.unmute": "Mikrofon im Sprachdialog einschalten",
  "voiceDialog.ui.mode": "Sprachdialogmodus",
  "workflowHandoff.ui.run": "Workflow-Lauf {label} – {status}",
  "governedDelivery.ui.confirmHighRisk": "Ich bestätige diesen Merge mit hohem Risiko",
  "governedDelivery.ui.createPr": "Pull Request erstellen",
  "governedDelivery.ui.updatePr": "Pull Request aktualisieren",
  "gitClientWindow.ui.tabChanges": "Änderungen",
  "gitClientWindow.ui.tabHistory": "Verlauf",
  "resourceLimits.ui.yes": "Ja",
  "resourceLimits.ui.no": "Nein",
  "resourceLimits.ui.yesBreached": "Ja (überschritten)",
  "agentGate.ui.allowAfterReview": "{kind}-Aktion nach Prüfung erlauben",
  "agentGate.ui.noExtraAuthority": "Keine zusätzliche BFF-Berechtigung oder autonome Folgeaktion",
  "workflowHandoff.ui.statusQueued": "in Warteschlange",
  "workflowHandoff.ui.statusPending": "ausstehend",
  "workflowHandoff.ui.statusRunning": "läuft",
  "workflowHandoff.ui.statusCompleted": "abgeschlossen",
  "workflowHandoff.ui.statusFailed": "fehlgeschlagen",
  "workflowHandoff.ui.statusCancelled": "abgebrochen",
  "voiceDialog.ui.personaMale": "Männliche Stimme",
  "voiceDialog.ui.personaFemale": "Weibliche Stimme",
  "voiceDialog.ui.personaNeutral": "Neutrale Stimme",
  "gitClientWindow.sync.run": "Sync ausführen: {state}",
  "gitClientWindow.sync.syncing": "wird synchronisiert",
  "workflowHandoff.ui.evidence": "Nachweis",
  "relationshipDialog.ui.cancel": "Abbrechen",
  "relationshipDialog.ui.close": "Schließen",
  "relationshipDialog.ui.dismiss": "Verwerfen",
  "relationshipDialog.ui.type": "Typ",
  "relationshipDialog.ui.relationshipType": "Beziehungstyp",
  "relationshipDialog.ui.summaryOptional": "Zusammenfassung (optional, ≤240 Zeichen)",
  "relationshipDialog.ui.validating": "Wird geprüft…",
  "relationshipDialog.ui.creating": "Wird erstellt…",
  "relationshipDialog.ui.create": "Erstellen",
  "gatewaySetup.ui.timeoutPositive": "{label} muss eine positive ganze Zahl in Millisekunden sein.",
  "gatewaySetup.ui.requestTimeoutLabel": "Anfrage-Timeout",
  "gatewaySetup.ui.voiceRequestTimeoutLabel": "Sprachanfrage-Timeout",
  "gatewaySetup.ui.timeoutInvalid": "Der Anfrage-Timeout ist ungültig.",
  "gatewaySetup.ui.foundryDeploymentsRequired":
    "Microsoft Foundry benötigt Deployment-Namen. Füge die Namen aus dem Tab „Deployments“ ein.",
  "gatewaySetup.ui.success.verifiedAndFigma": "{verified} und Figma-Zugriffstoken.{skipped}",
  "gatewaySetup.ui.success.verified": "{verified}.{skipped}",
  "gatewaySetup.roles.checking": "Modellrollen werden geprüft…",
  "gatewaySetup.roles.chat": "Neue Chats: {model}",
  "gatewaySetup.roles.search": "Suchmodell: {model}",
  "gatewaySetup.roles.reranker": "Reranker: {model}",
  "gatewaySetup.roles.noChat": "Kein Modell bereit",
  "gatewaySetup.roles.noSearch": "Einrichtung erforderlich",
  "gatewaySetup.roles.off": "Aus",
  "gatewaySetup.roles.unavailable":
    "Keiko hat die Verbindung gespeichert, konnte aber die Modellliste nicht laden. Prüfe die Modellrollen in den Einstellungen.",
  "gatewaySetup.ui.verifiedModels.one": "{count} Workflow-Chatmodell geprüft",
  "gatewaySetup.ui.verifiedModels.other": "{count} Workflow-Chatmodelle geprüft",
  "agentGate.ui.approve": "Genehmigen",
  "agentGate.ui.reject": "Ablehnen",
  "governedDelivery.ui.merge": "Merge",
  "governedDelivery.ui.preview": "Vorschau",
  "governedDelivery.ui.readiness": "Bereitschaft",
  "governedDelivery.ui.action": "Aktion",
  "governedDelivery.ui.create": "Erstellen",
  "governedDelivery.ui.pullRequest": "Pull Request",
  "governedDelivery.ui.update": "Aktualisieren",
  "gitClientWindow.ui.recent": "Zuletzt verwendet",
  "gitClientWindow.ui.repositoryUnavailable": "Nicht verfügbar",
  "gitClientWindow.ui.repositoryUnreadableNote":
    "Keiko kann den Ort dieses Ordners gerade nicht lesen. Den Zugriff wiederherstellen oder das Repository in der Coding Workbench entfernen.",
  "gitClientWindow.ui.error": "Fehler",
  "gitClientWindow.ui.commitLateError":
    "Der Commit wurde aufgezeichnet, obwohl Git einen späten Fehler gemeldet hat. Prüfe den Repository-Zustand, bevor du erneut committest.",
  "gitClientWindow.ui.offeredUndo":
    "Ein fertiger Workbench-Lauf bietet in diesem Repository noch „Rückgängig“ an, und dieser Schritt würde seine Dateien ändern. Es wurde nichts geändert. „Rückgängig“ wird angeboten, bis der nächste Lauf beginnt, höchstens 30 Minuten. Ein neuer Branch vom aktuellen Branch geht sofort.",
  "gitClientWindow.ui.repositoryBusy":
    "Ein anderer Git-Vorgang hat dieses Repository gerade gesperrt oder verändert, zum Beispiel in einer anderen Workbench. Es wurde nichts geändert. Warte, bis er fertig ist, und versuche es dann erneut.",
  "gitClientWindow.ui.leftoverLock":
    "Wenn die Meldung bleibt und kein Git mehr läuft, hat ein abgestürztes Git seine Sperre liegen lassen. Lösche dann die Sperrdatei und versuche es erneut: meist index.lock im Ordner .git des Repositorys, bei einem Arbeitsbereich einer Aufgabe im Ordner .git/worktrees dieses Repositorys.",
  "gitClientWindow.ui.commitSigningRecovery":
    "Git konnte diesen Commit nicht signieren. Prüfe den Signaturschlüssel (user.signingKey) und das Signaturformat (gpg.format) des Repositorys. Stelle sicher, dass Keiko das Signaturprogramm ausführen kann (gpg für OpenPGP oder ssh-keygen für SSH). Klicke danach erneut auf Commit.",
  "figmaJson.ui.qiSource": "QI-Quelle",
  "figmaJson.ui.retry": "Erneut versuchen",
  "chatHistoryPanel.ui.new": "Neu",
  "chatHistoryPanel.ui.search": "Suchen",
  "inspectorPanel.ui.authority": "Berechtigung",
  "inspectorPanel.ui.configuration": "Konfiguration",
  "inspectorPanel.ui.governance": "Governance",
  "inspectorPanel.ui.lifecycle": "Lebenszyklus",
  "inspectorPanel.ui.persistence": "Persistenz",
  "inspectorPanel.ui.position": "Position",
  "inspectorPanel.ui.size": "Größe",
  "inspectorPanel.ui.state": "Zustand",
  "inspectorPanel.ui.trust": "Vertrauen",
  "inspectorPanel.ui.workspace": "Arbeitsbereich",
  "pluginsPanel.ui.connectors": "Connectors",
  "pluginsPanel.ui.mcpServers": "MCP-Server",
  "relationshipPanel.ui.activity": "Aktivität",
  "relationshipPanel.ui.archive": "Archivieren",
  "relationshipPanel.ui.cardinality": "Kardinalität",
  "relationshipPanel.ui.dismiss": "Verwerfen",
  "relationshipPanel.ui.kind": "Art",
  "relationshipPanel.ui.reconnect": "Wieder verbinden",
  "relationshipPanel.ui.reference": "Referenz",
  "relationshipPanel.ui.relationship": "Beziehung",
  "relationshipPanel.ui.retry": "Erneut versuchen",
  "relationshipPanel.ui.revoke": "Widerrufen",
  "relationshipPanel.ui.semantics": "Semantik",
  "relationshipPanel.ui.source": "Quelle",
  "relationshipPanel.ui.state": "Zustand",
  "relationshipPanel.ui.target": "Ziel",
  "relationshipPanel.ui.focus": "Fokus",
  "relationshipPanel.ui.lifecycle": "Lebenszyklus",
  "relationshipPanel.ui.relationships": "Beziehungen",
  "resourceLimits.ui.breached": "Überschritten",
  "resourceLimits.ui.dimension": "Dimension",
  "resourceLimits.ui.enforced": "Erzwungen",
  "resourceLimits.ui.limit": "Limit",
  "resourceLimits.ui.step": "Schritt",
  "relationshipPanel.ui.sourceEndpoint": "Quellendpunkt",
  "relationshipPanel.ui.targetEndpoint": "Zielendpunkt",
  "governedDelivery.ui.readinessUnknown": "nicht verfügbar",
  "governedDelivery.ui.policyBlocked": "gesperrt",
  "governedDelivery.ui.policyAllowed": "erlaubt",
  "governedDelivery.ui.blockerDetail": "Hindernis: {code}",
  "governedDelivery.ui.policyDetail": "Richtliniengrund: {code}",
  "governedDelivery.prRecommendation.create-as-draft": "einen Pull Request als Entwurf erstellen",
  "governedDelivery.prRecommendation.create-as-ready": "einen Pull Request zur Prüfung erstellen",
  "governedDelivery.prRecommendation.update-to-ready": "den Pull Request zur Prüfung freigeben",
  "governedDelivery.prRecommendation.keep-as-draft": "den Pull Request als Entwurf behalten",
  "governedDelivery.prRecommendation.keep-as-is": "den Pull Request beibehalten",
  "governedDelivery.prRecommendation.blocked": "die folgenden Hindernisse beheben",
  "governedDelivery.prBlocker.head-unpublished": "Pushe den Quellbranch auf den Server.",
  "governedDelivery.prBlocker.base-missing": "Der Zielbranch ist nicht verfügbar.",
  "governedDelivery.prBlocker.head-equals-base": "Wähle einen anderen Zielbranch.",
  "governedDelivery.prBlocker.draft-pr": "Der Pull Request ist ein Entwurf.",
  "governedDelivery.prBlocker.required-checks-failing":
    "Eine erforderliche Prüfung ist fehlgeschlagen.",
  "governedDelivery.prBlocker.checks-pending": "Die Prüfungen laufen noch.",
  "governedDelivery.prBlocker.approval-insufficient": "Weitere Freigaben sind erforderlich.",
  "governedDelivery.prBlocker.merge-conflict": "Löse die Merge-Konflikte.",
  "governedDelivery.prBlocker.provider-error":
    "Keiko konnte den Status des Pull Requests nicht lesen.",
  "governedDelivery.prBlocker.unknown":
    "Keiko konnte nicht feststellen, ob der Pull Request zur Prüfung bereit ist.",
  "governedDelivery.ui.mergeServer": "GitHub-Server: {server}",
  "governedDelivery.ui.mergeRunning": "Die Merge-Anfrage läuft.",
  "governedDelivery.ui.mergeError": "Die Merge-Anfrage konnte nicht verarbeitet werden.",
  "governedDelivery.ui.mergePreviewReady": "Die Merge-Vorschau ist bereit.",
  "governedDelivery.mergeOutcome.succeeded": "Merge erfolgreich.",
  "governedDelivery.mergeOutcome.blocked": "Der Merge ist gesperrt.",
  "governedDelivery.mergeOutcome.approval-required": "Der Merge braucht eine Freigabe.",
  "governedDelivery.mergeOutcome.failed": "Der Merge ist fehlgeschlagen.",
  "governedDelivery.mergeOutcome.recovery-required":
    "Prüfe den Pull Request auf dem Server, bevor du es erneut versuchst.",
  "governedDelivery.ui.yes": "ja",
  "governedDelivery.ui.no": "nein",
  "governedDelivery.ui.mergeable": "Mergefähig: {value}",
  "governedDelivery.ui.recommendation": "Empfehlung: {value}",
  "governedDelivery.ui.policy": "Richtlinie: {value}",
  "governedDelivery.ui.riskSeverity": "Risiko: {riskClass} (Schweregrad {severity})",
  "governedDelivery.ui.approvalRequired": "Endgültige Genehmigung erforderlich: {value}",
  "governedDelivery.ui.blocker": "Blocker: {code} ({remediation})",
  "governedDelivery.ui.remoteObject": "Remote-PR-Objekt: {value}",
  "governedDelivery.ui.exists": "vorhanden",
  "governedDelivery.ui.notCreated": "noch nicht erstellt",
  "governedDelivery.ui.reviewReady": "Bereit für Review: {value}",
  "governedDelivery.ui.riskNarrative": "Risiko: {riskClass} — {narrative}",
  "governedDelivery.ui.blockerCode": "Blocker: {code}",
  "governedDelivery.ui.suggestedLabels": "Vorgeschlagene Labels: {value}",
  "governedDelivery.ui.linkedIssues": "Verknüpfte Issues: {value}",
  "editor.ui.keepLocal": "Lokale Version behalten",
  "editor.ui.reload": "Neu laden",
  "editor.ui.reloadExternal": "Externe Änderungen neu laden",
  "editor.ui.closeCompare": "Vergleich schließen",
  "editor.ui.compare": "Vergleichen",
  "editor.ui.useDisk": "Datenträger-Version verwenden",
  "editor.ui.cancel": "Abbrechen",
  "editor.ui.srExternal":
    "Gegenüberstellung der neuesten Datei auf dem Datenträger und des lokalen Editor-Puffers. „Lokale Version behalten“ erhält deinen Puffer; „Neu laden“ ersetzt ihn durch die Datei auf dem Datenträger.",
  "editor.ui.srRecovery":
    "Gegenüberstellung der Datei auf dem Datenträger und der wiederhergestellten ungespeicherten Änderungen. „Lokale Version behalten“ stellt die wiederhergestellten Änderungen her; „Datenträger-Version verwenden“ behält die Datei auf dem Datenträger.",
  "editor.ui.loadingFile": "Datei wird geladen…",
  "editor.ui.openDocuments": "Geöffnete Dokumente",
  "editor.ui.hiddenDocuments": "Ausgeblendete geöffnete Dokumente",
  "editor.ui.discardTitle": "Ungespeicherte Änderungen verwerfen?",
  "editor.ui.discardReload": "Verwerfen und neu laden",
  "editor.ui.recoveredDiskChanged":
    "Wiederhergestellte Editor-Änderungen sind verfügbar, und die Datei auf dem Datenträger hat sich geändert.",
  "editor.ui.recovered": "Wiederhergestellte ungespeicherte Editor-Änderungen sind verfügbar.",
  "editor.ui.restoreUnsaved": "Ungespeicherte Änderungen wiederherstellen",
  "editor.ui.discard": "Verwerfen",
  "editor.ui.reloadWarning":
    "Das Neuladen vom Datenträger ersetzt diesen Puffer durch die gespeicherte Datei und verwirft deine ungespeicherten Editor-Änderungen{location}.",
  "editor.ui.inFile": "in {file}",
  "editor.ui.unsavedTitle": "Ungespeicherte Editor-Änderungen",
  "editor.ui.closeSaveFailed":
    "Die Datei konnte nicht gespeichert werden und bleibt deshalb geöffnet.",
  "editor.ui.unsavedHint":
    "Wähle, wie mit diesen Dateien verfahren werden soll, bevor es weitergeht.",
  "editor.ui.saving": "Wird gespeichert...",
  "editor.ui.save": "Speichern",
  "editor.ui.splitControls": "Steuerung der Editor-Teilung",
  "editor.ui.splitRight": "{file} nach rechts teilen",
  "editor.ui.splitDown": "{file} nach unten teilen",
  "editor.ui.closeSplit": "Teilung {file} schließen",
  "editor.ui.editor": "Editor",
  "editor.ui.resizeSplit": "Editor-Teilung anpassen",
  "editor.ui.showTree": "Projektbaum anzeigen",
  "editor.ui.hideTree": "Projektbaum ausblenden",
  "editor.ui.files": "Editor-Dateien",
  "editor.ui.resizeTree": "Projektbaum anpassen",
  "editor.ui.breadcrumbs": "Editor-Brotkrümelnavigation",
  "editor.ui.fileSymbols": "Symbole der aktuellen Datei",
  "editor.ui.dropTab": "Tab ablegen: {zone}",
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
    "Prüfe jede registrierte Wurzel und triff eine ausdrückliche Vertrauensentscheidung. Vertrauensentscheidungen werden vom lokalen Server gespeichert und durchgesetzt.",
  "workspaceTrust.management.digestHelp":
    "Eine Freigabe ist an die aktuelle Arbeitsbereichsidentität und das Manifest gebunden. Keiko kehrt in den eingeschränkten Modus zurück, wenn sich eines davon ändert.",
  "workspaceTrust.management.empty": "Keine registrierten Arbeitsbereichswurzeln verfügbar.",
  "workspaceTrust.settings.description":
    "Prüfe oder widerrufe das Ausführungsvertrauen registrierter Arbeitsbereichswurzeln.",
  "workspaceTrust.settings.open": "Arbeitsbereichsvertrauen öffnen",
  "modelSpeed.level.fast": "Zügig",
  "modelSpeed.level.moderate": "Mäßig",
  "modelSpeed.level.slow": "Langsam",
  "modelSpeed.details": "Modellgeschwindigkeit: {level}, etwa {rate}.",
  "modelSpeed.detailsWithFirst":
    "Modellgeschwindigkeit: {level}, etwa {rate}. Erste Ausgabe des gemessenen Schritts nach {firstToken}.",
  "modelSpeed.gauge.title": "Modellgeschwindigkeit",
  "modelSpeed.gauge.rate": "{rate} {unit}",
  "modelSpeed.gauge.unit": "Token/s",
  "modelSpeed.gauge.spokenUnit": "Token pro Sekunde",
  "modelSpeed.gauge.firstText": "Erste Ausgabe des gemessenen Schritts nach {time}",
  "modelSpeed.gauge.bounds":
    "Grün ab {fast} Token/s, Gelb ab {slow}, Rot unter {slow}. Geschätzt aus dem Text, den das Modell streamt.",
  "modelSpeed.gauge.last": "Zuletzt gemessen: {rate}",
  "modelSpeed.gauge.measuring": "Modellgeschwindigkeit. Die Geschwindigkeit wird gemessen.",
  "modelSpeed.gauge.noneShort": "Noch keine Messung",
  "modelSpeed.gauge.unratedShort": "Zu wenige Messwerte",
  "modelSpeed.gauge.none": "Noch keine Antwort gemessen.",
  "modelSpeed.gauge.unrated": "Ausgabe empfangen. Zu wenige Messwerte für eine Schätzung.",
  "modelSpeed.gauge.unratedLabel":
    "Modellgeschwindigkeit. Ausgabe empfangen. Zu wenige Messwerte für eine Schätzung.",
  "modelSpeed.gauge.live": "Live, während das Modell antwortet.",
  "modelSpeed.gauge.restLabel": "Modellgeschwindigkeit. Zuletzt gemessen: etwa {rate}.",
  "modelSpeed.gauge.noneLabel": "Modellgeschwindigkeit. Noch keine Antwort gemessen.",
  "modelWait.searchingAgain": "Keiko durchsucht die Dokumente erneut.",
  "modelWait.slow": "Das Modell antwortet gerade langsam. Keiko wartet weiter.",
  "modelWait.retrying": "Der Modelldienst ist gerade ausgelastet. Keiko versucht es weiter.",
  "modelWait.elapsed": "wartet seit {elapsed}",
  "modelWait.tool": "{tool} antwortet noch. Keiko wartet weiter.",
  // Texts that only lazily loaded windows and dialogs read. They live here rather than in the
  // core catalog, which every page loads before it starts.
  "common.on": "an",
  "common.off": "aus",
  "common.advanced": "erweitert",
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
  "updates.versionUnknown": "unbekannt",
  "updates.status.available": "Update verfügbar",
  "updates.status.critical": "Kritisches Update verfügbar",
  "updates.status.unavailable": "Update-Status nicht verfügbar",
  "updates.status.releaseUnavailable": "Update-Prüfung nicht verfügbar",
  "updates.status.installing": "Update wird installiert",
  "updates.status.restart": "Neustart erforderlich",
  "updates.status.success": "Update installiert",
  "updates.status.failed": "Update fehlgeschlagen",
  "updates.remediation.restart": "Neustart erforderlich",
  "updates.remediation.repair": "Lokale Statusreparatur",
  "updates.remediation.reindex": "Lokales Wissen neu einlesen",
  "updates.remediation.migration": "Migration erforderlich",
  "updates.remediation.manualReview": "Prüfung erforderlich",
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
} satisfies OptionalWidgetMessageCatalog;

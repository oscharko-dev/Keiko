import type { OwnErrorTextKey } from "./format-error-i18n.en";

// #3591: a slow gateway is not a broken gateway, and no gateway timeout text blames the size of the
// request.
export const ERROR_TEXT_DE_MESSAGES: Readonly<Record<OwnErrorTextKey, string>> = {
  "chat.error.title.unknown": "Etwas ist schiefgegangen",
  "chat.error.title.request": "Anfrage fehlgeschlagen",
  "chat.error.title.tooBroad": "Frage zur verbundenen Quelle eingrenzen",
  "chat.error.title.tooBroad.remediation":
    "Frage nach einer bestimmten Datei, einem Ordner, Symbol, Bezeichner oder genauen Wortlaut. Bei weiten Fragen über große Projektordner zuerst den Bereich unter Dateien eingrenzen.",
  "chat.error.modelChecking.title": "Das Modell wird noch geprüft",
  "chat.error.attachmentsUnsaved.title": "Deine Anhänge sind noch nicht gespeichert",
  "chat.error.attachmentCleanup.title": "Die Bildkopie wird später entfernt",
  "chat.error.skillSelection.title": "Die Skill-Auswahl konnte nicht aktualisiert werden",
  "chat.error.clarification.message":
    "Keiko braucht mehr Kontext, um die verbundenen Quellen gezielt zu durchsuchen.",
  "chat.error.clarification.empty": "Die verbundene Quelle enthält nichts Durchsuchbares.",
  "chat.error.clarification.unsearchable": "Die verbundene Quelle konnte nicht durchsucht werden.",
  "chat.error.clarification.examples": "Zum Beispiel:",
  "chat.error.clarification.title": "Keiko braucht mehr Kontext",
  "chat.error.clarification.remediation":
    "Nenne eine konkrete Datei, einen Bezeichner, eine Fehlermeldung oder einen genauen Wortlaut.",
  "chat.error.modelHeld.title": "Wähle ein anderes Modell",
  "chat.error.modelHeld.message": "Das ausgewählte Modell kann gerade nicht antworten.",
  "chat.error.modelHeld.remediation":
    "Wähle ein anderes Modell oder versuche es später noch einmal mit diesem.",
  "chat.error.modelRemoved.title": "Wähle ein anderes Modell",
  "chat.error.modelRemoved.message":
    "Das für diesen Chat gewählte Modell ist nicht mehr verfügbar.",
  "chat.error.modelRemoved.remediation": "Wähle ein anderes Modell, um weiterzumachen.",
  "chat.error.modelNotReady.title": "Modellprüfung erforderlich",
  "chat.error.modelNotReady.message":
    "Die Bereitschaftsprüfung für das ausgewählte Modell fehlt, ist nicht mehr gültig oder ist fehlgeschlagen.",
  "chat.error.modelNotReady.remediation":
    "Öffne Einstellungen > Modelle, führe die Bereitschaftsprüfung für das ausgewählte Modell aus und sende deine Nachricht anschließend erneut.",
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
  "chat.error.jiraAuthentication.waitTitle": "Neues Jira-Token nötig",
  "chat.error.jiraAuthentication.message":
    "Jira hat das Token dieser Verbindung abgelehnt. Es ist möglicherweise abgelaufen oder widerrufen worden.",
  "chat.error.jiraAuthentication.remediation":
    "Öffne das Fenster Knowledge Pods, ersetze das Token am Jira Pod und verifiziere die Verbindung. Dieser Chat und sein Entwurf bleiben erhalten. Prüfe vor einer weiteren Änderung den Stand in Jira.",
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
  "chat.error.jiraSignInCheck.title": "Keiko konnte deine Jira-Anmeldung nicht bestätigen",
  "chat.error.jiraSignInCheck.message": "Öffne Knowledge Pods und prüfe die Jira-Verbindung.",
  "chat.error.jiraPodVerification.title": "Jira Pod muss geprüft werden",
  "chat.error.jiraPodVerification.message":
    "Der Jira Pod muss erneut geprüft werden, bevor dieser Chat ihn nutzen kann. Prüfe ihn im Fenster Knowledge Pods.",
  "chat.error.jiraPodVerification.remediation":
    "Öffne das Fenster Knowledge Pods, prüfe die Jira-Verbindung und sende deine Nachricht dann erneut.",
  "chat.error.jiraPodConnectionChanged.title": "Jira-Verbindung geändert",
  "chat.error.jiraPodConnectionChanged.message":
    "Die Jira-Verbindung hat sich geändert, nachdem dieser Chat seinen Jira Pod gewählt hat. Wähle den Jira Pod erneut.",
  "chat.error.jiraPodConnectionChanged.remediation":
    "Öffne das Menü Konnektoren über der Unterhaltung, schalte den Jira Pod erneut ein und sende deine Nachricht dann erneut.",
  "chat.error.jiraPodUnsupportedVersion.title": "Diese Jira-Version wird nicht unterstützt",
  "chat.error.jiraPodUnsupportedVersion.message":
    "Der Jira Pod läuft mit einer Version, mit der Keiko nicht arbeiten kann: Keiko benötigt Jira Data Center 10.3.0 oder neuer.",
  "chat.error.jiraPodUnsupportedVersion.remediation":
    "Aktualisiere Jira oder wähle einen anderen Jira Pod.",
  "chat.error.gatewayTimeout.title": "Das Modell-Gateway hat nicht rechtzeitig geantwortet",
  "chat.error.gatewayTimeout.message":
    "Das Modell-Gateway hat die Anfrage nicht innerhalb von Keikos Wartezeit abgeschlossen. Keiko wartet bei einem langsamen Gateway minutenlang; das bedeutet in der Regel, dass das Gateway oder das Modell hängt – nicht, dass die Anfrage zu groß war.",
  "chat.error.gatewayTimeout.remediation":
    "Versuche es erneut oder prüfe in den Einstellungen Gateway-URL, Proxy und Deployment, wenn es wiederholt auftritt.",
  "chat.error.timeLimit.title": "Keikos Zeitlimit ist abgelaufen",
  "chat.error.timeLimit.message":
    "Keiko hat an seinem eigenen Zeitlimit für diesen Schritt aufgehört zu warten. Das heißt nicht, dass das Modell oder das Gateway ausgefallen ist.",
  "chat.error.timeLimit.remediation":
    "Sende die Nachricht erneut. Wenn es wieder passiert, frage enger oder verbinde weniger Quellen.",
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
    "Kürze die Nachricht, beginne einen neuen Chat oder wähle ein Modell mit größerem Kontextfenster.",
  "chat.error.attemptAdmission.title": "Versuchsgrenze der Anfrage erreicht",
  "chat.error.attemptAdmission.message":
    "Keiko hat weitere Modellversuche gestoppt, um die Grenzen dieser Anfrage einzuhalten. Ein früherer Versuch kann Tokens verwendet haben, obwohl keine Antwort empfangen wurde.",
  "chat.error.attemptAdmission.remediation":
    "Prüfe das Modell-Gateway, bevor du eine neue Anfrage sendest.",
  "chat.error.imageUnavailable.message":
    "Keiko bewahrt ein angehängtes Bild nur kurz und nur für die aktuelle Browser-Verbindung auf. Hänge es erneut an und frage noch einmal.",
  "chat.error.attachmentOversized.message":
    "Angehängte Inhalte sind zu groß. Kürze oder entferne sie.",
  "chat.error.group.retry.title": "Bitte versuche es noch einmal",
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
};

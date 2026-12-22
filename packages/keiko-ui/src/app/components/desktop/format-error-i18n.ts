import {
  formatI18nMessage,
  readStoredLocale,
  translate,
  type Locale,
  type MessageValues,
} from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-messages.en";

// The sentences of `format-error.ts`, in both languages. They travel with that module, which the
// Chat loads on demand: in the base catalog they were 2.5 KB (gzip) of every first page load, whose
// size limit is fixed, and a German window showed them in English until its catalog had arrived.

const ERROR_TEXT_EN_MESSAGES = {
  "chat.error.modelNotReady.title": "Model verification needed",
  "chat.error.modelNotReady.message":
    "A readiness check is missing, no longer valid, or failed for the selected model.",
  "chat.error.modelNotReady.remediation":
    "Open Settings > Models, run the readiness check for the selected model, then send your message again.",
  "chat.error.capabilityUnavailable.title": "Model capability unavailable",
  "chat.error.capabilityUnavailable.message":
    "The selected model cannot currently run the required Chat capabilities.",
  "chat.error.capabilityUnavailable.remediation":
    "Choose an available Chat model that supports the required capabilities.",
  "chat.error.scopeChanged.title": "Connected sources changed",
  "chat.error.scopeChanged.message":
    "The connected sources changed in the meantime. The request was not run with an outdated source list.",
  "chat.error.scopeChanged.remediation":
    "Check the Chat's current sources, then send your request again.",
  "chat.error.jiraAuthentication.title": "Jira authentication failed",
  "chat.error.jiraAuthentication.message":
    "Jira rejected the token of this connection. It may have expired or been revoked.",
  "chat.error.jiraAuthentication.remediation":
    "Open the Knowledge Pods window, replace the token on the Jira Pod and verify the connection. This Chat and its draft stay as they are. Before requesting another change, check its outcome in Jira.",
  "chat.error.knowledgePodUnavailable.title": "Knowledge Pod unavailable",
  "chat.error.knowledgePodUnavailable.message":
    "The selected Knowledge Pod no longer exists or is being deleted. Choose another Knowledge Pod.",
  "chat.error.knowledgePodUnavailable.remediation":
    "The list has been refreshed. Pick a Knowledge Pod from it.",
  "chat.error.knowledgeStoreUnavailable.title": "Knowledge Pods cannot be checked",
  "chat.error.knowledgeStoreUnavailable.message":
    "The Knowledge Pod store is unavailable, so the selection could not be checked. Try again in a moment.",
  "chat.error.knowledgeStoreUnavailable.remediation": "If this keeps happening, restart Keiko.",
  "chat.error.jiraPodUnavailable.title": "Jira Pod no longer available",
  "chat.error.jiraPodUnavailable.message":
    "The Jira Pod bound to this chat is no longer available. Choose a Jira Pod again.",
  "chat.error.jiraPodUnavailable.remediation":
    "Open the Connectors menu above the conversation and switch on a Jira Pod, then send your message again.",
  "chat.error.jiraPodVerification.title": "Jira Pod needs verification",
  "chat.error.jiraPodVerification.message":
    "The Jira Pod must be verified again before this chat can use it. Verify it in the Knowledge Pods window.",
  "chat.error.jiraPodVerification.remediation":
    "Open the Knowledge Pods window, verify the Jira connection, then send your message again.",
  "chat.error.jiraPodConnectionChanged.title": "Jira connection changed",
  "chat.error.jiraPodConnectionChanged.message":
    "The Jira connection changed after this chat chose its Jira Pod. Choose the Jira Pod again.",
  "chat.error.jiraPodConnectionChanged.remediation":
    "Open the Connectors menu above the conversation and switch the Jira Pod on again, then send your message again.",
  "chat.error.jiraPodUnsupportedVersion.title": "This Jira release is not supported",
  "chat.error.jiraPodUnsupportedVersion.message":
    "The Jira Pod runs a release Keiko cannot work with: Keiko requires Jira Data Center 10.3.0 or later.",
  "chat.error.jiraPodUnsupportedVersion.remediation": "Upgrade Jira, or choose another Jira Pod.",
  "chat.error.gatewayTimeout.title": "Model gateway did not answer in time",
  "chat.error.gatewayTimeout.message":
    "The model gateway did not complete the request within Keiko's wait limit. Keiko keeps waiting for minutes on a slow gateway, so this usually means the gateway or the model stalled — not that the request was too large.",
  "chat.error.gatewayTimeout.remediation":
    "Retry, or check gateway URL, proxy, and deployment in Settings if it keeps happening.",
  "chat.error.gatewayOutputExhausted.title": "Model ran out of output budget",
  "chat.error.gatewayOutputExhausted.message":
    "The model used its whole output budget before producing an answer, usually on reasoning. Have the gateway declare a larger max_output_tokens for this model, or choose a model with a smaller reasoning share, then retry.",
  "chat.error.gatewayOutputExhausted.remediation":
    "Raise the model's max output tokens in Settings, or switch to a model with a smaller reasoning share, then retry.",
  "chat.error.streamStalled.title": "Connection to the answer interrupted",
  "chat.error.streamStalled.message":
    "The connection to Keiko delivered nothing for a minute. The answer was stopped.",
  "chat.error.streamStalled.remediation":
    "Send the message again. If it keeps happening, check the network, the proxy, or whether Keiko restarted.",
  "chat.error.contextOverflow.title": "Request larger than the context window",
  "chat.error.contextOverflow.message":
    "The request exceeds the model's context window. If the provider reports its window, Keiko adopts it.",
  "chat.error.contextOverflow.remediation":
    "Shorten the message or choose a model with a larger context window.",
  "chat.error.attemptAdmission.title": "Request attempt limit reached",
  "chat.error.attemptAdmission.message":
    "Keiko stopped further model attempts to stay within this request's limits. An earlier attempt may have used tokens even though no answer was received.",
  "chat.error.attemptAdmission.remediation":
    "Check the model gateway before sending a new request.",
  "chat.error.attachmentOversized.message": "Attached content is too large. Shorten or remove it.",
  "chat.error.group.retry.title": "Please try again",
  "chat.error.group.retry.remediation":
    "Send your message again in a moment. If it keeps happening, give the Support ID to whoever runs Keiko.",
  "chat.error.group.stopped.title": "Stopped",
  "chat.error.group.stopped.message": "This answer was stopped.",
  "chat.error.group.stopped.remediation": "Send your message again if you still want an answer.",
  "chat.error.group.inProgress.title": "An answer is still being written",
  "chat.error.group.inProgress.message": "This chat is still working on the previous message.",
  "chat.error.group.inProgress.remediation":
    "Wait for the answer to finish, or stop it, then send your message.",
  "chat.error.group.modelDeclined.title": "The model declined this request",
  "chat.error.group.modelDeclined.message":
    "The model chose not to answer this request. Sending it again unchanged gets the same result.",
  "chat.error.group.modelDeclined.remediation": "Rephrase the request or ask in a different way.",
  "chat.error.group.gatewaySignIn.title": "The model gateway refused the sign-in",
  "chat.error.group.gatewaySignIn.message":
    "Keiko's access key for the model gateway was not accepted.",
  "chat.error.group.gatewaySignIn.remediation":
    "Only the person who runs the model gateway can fix this: the sign-in (API key) has to be renewed in Settings.",
  "chat.error.group.proxyUnreachable.title": "The proxy cannot be reached",
  "chat.error.group.proxyUnreachable.message":
    "Keiko cannot reach the proxy that leads to the model gateway.",
  "chat.error.group.proxyUnreachable.remediation":
    "Ask the person who runs the network to check the proxy address and that the proxy is running.",
  "chat.error.group.proxySignIn.title": "The proxy asks for a sign-in",
  "chat.error.group.proxySignIn.message":
    "The proxy in front of the model gateway rejected Keiko's sign-in or needs one.",
  "chat.error.group.proxySignIn.remediation":
    "Ask the person who runs the network for the proxy credentials and enter them in Settings.",
  "chat.error.group.proxyFailed.title": "The connection through the proxy failed",
  "chat.error.group.proxyFailed.message":
    "The proxy could not set up the connection to the model gateway.",
  "chat.error.group.proxyFailed.remediation":
    "Try again. If it keeps happening, ask the person who runs the network to check the proxy and the gateway address.",
  "chat.error.group.proxyBlocked.title": "The proxy blocks the model gateway",
  "chat.error.group.proxyBlocked.message":
    "A rule of the proxy blocks the connection to the model gateway.",
  "chat.error.group.proxyBlocked.remediation":
    "The network team has to allow this connection; changing Keiko's settings does not help.",
  "chat.error.group.gatewayCertificate.title": "The gateway's certificate is not trusted",
  "chat.error.group.gatewayCertificate.message":
    "The secure connection to the model gateway failed because its certificate is not accepted.",
  "chat.error.group.gatewayCertificate.remediation":
    "Ask the person who runs the model gateway to add the right certificate authority in the gateway settings.",
  "chat.error.group.configChanged.title": "The model settings changed",
  "chat.error.group.configChanged.message":
    "The model gateway settings changed while your message was being sent.",
  "chat.error.group.configChanged.remediation": "Send your message again.",
  "chat.error.group.configInvalid.title": "The model gateway configuration is invalid",
  "chat.error.group.configInvalid.message":
    "Keiko cannot use the configured model gateway settings.",
  "chat.error.group.configInvalid.remediation":
    "Ask the person who runs the model gateway to correct the configuration in Settings > Models.",
  "chat.error.group.modelUnavailable.title": "This model is not available",
  "chat.error.group.modelUnavailable.message": "The model gateway does not know the chosen model.",
  "chat.error.group.modelUnavailable.remediation": "Choose another model in the model picker.",
  "chat.error.group.noModel.title": "No model is set up",
  "chat.error.group.noModel.message": "Keiko has no model to answer with.",
  "chat.error.group.noModel.remediation": "Set one up in Settings > Models.",
  "chat.error.group.tooLarge.title": "The request is too large",
  "chat.error.group.tooLarge.remediation":
    "Reduce the selected scope or remove large attachments, then send it again.",
  "chat.error.group.unsupported.title": "That cannot be used here",
  "chat.error.group.unsupported.remediation":
    "Remove the attachment, or choose another model or option.",
  "chat.error.group.invalidPath.title": "The folder or file cannot be used",
  "chat.error.group.invalidPath.remediation": "Choose another folder or file in Files.",
  "chat.error.group.reload.title": "Something changed — reload",
  "chat.error.group.reload.message":
    "The chat, the project or a selection changed while you were working.",
  "chat.error.group.reload.remediation": "Reload the chat view and send your message again.",
  "chat.error.group.chatClosed.title": "This chat is in the trash",
  "chat.error.group.chatClosed.message": "A chat in the trash cannot receive messages.",
  "chat.error.group.chatClosed.remediation": "Restore the chat or open another one.",
  "chat.error.group.regenerateRefused.title": "This answer cannot be regenerated",
  "chat.error.group.regenerateRefused.message":
    "Regenerating is not possible while a folder, a Knowledge Pod, Jira or Git changes are connected.",
  "chat.error.group.regenerateRefused.remediation": "Send the question again as a new message.",
  "chat.error.group.other.title": "That did not work",
  "chat.error.group.other.remediation":
    "Try again. If it keeps happening, give the Support ID to whoever runs Keiko.",
} as const;

const ERROR_TEXT_DE_MESSAGES: Readonly<Record<keyof typeof ERROR_TEXT_EN_MESSAGES, string>> = {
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

type OwnErrorTextKey = keyof typeof ERROR_TEXT_EN_MESSAGES;

/** A sentence of this catalog, or one of the base catalog that other surfaces use as well. */
export type ErrorTextKey = OwnErrorTextKey | MessageKey;

const ERROR_TEXT_MESSAGES = { en: ERROR_TEXT_EN_MESSAGES, de: ERROR_TEXT_DE_MESSAGES } as const;

function isOwnKey(key: ErrorTextKey): key is OwnErrorTextKey {
  return Object.hasOwn(ERROR_TEXT_EN_MESSAGES, key);
}

export function translateErrorText(
  locale: Locale,
  key: ErrorTextKey,
  values?: MessageValues,
): string {
  if (!isOwnKey(key)) return translate(locale, key, values);
  return formatI18nMessage(ERROR_TEXT_MESSAGES[locale][key], values);
}

/** For `format-error.ts`, which is no component: the locale is resolved here, not by a hook. */
export function errorTextForSelectedLocale(key: ErrorTextKey): string {
  return translateErrorText(readStoredLocale(), key);
}

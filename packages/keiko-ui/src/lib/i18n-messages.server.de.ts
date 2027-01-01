// The server answers a refused or failed request with an English sentence. This table gives the
// German interface that sentence in German. It ships with the lazily loaded German catalog and is
// applied where a server error becomes an ApiError (`serverApiError`), so no surface has to
// translate on its own.
//
// Order: the exact sentence, then a sentence with a variable part, then the error code. Without a
// match a general German sentence stands in. Only an exact match says everything the server said, so
// every other answer keeps the server's own sentence as the technical message.

const NO_POD = "Dieser Knowledge Pod existiert nicht mehr.";
const NO_SEARCH_MODEL =
  "Es ist kein Suchmodell verfügbar. Wähle zuerst eines unter Einstellungen › Modelle.";
const TOO_LARGE = "Die Anfrage ist zu groß.";
const REFUSED_FOLDER =
  "Dieser Ort ist gesperrt. Keiko liest ihn nicht ein. Wähle einen anderen Ordner.";
const DECIDE_EVERY_POD =
  "Entscheide für jeden Knowledge Pod: neu einlesen, löschen oder unverändert lassen.";
const RELOAD = "Lade die Seite neu und versuche es noch einmal.";

const SENTENCES: ReadonlyMap<string, string> = new Map([
  // Knowledge Pods
  [
    "A chosen Knowledge Pod no longer exists. Check the choices and start again.",
    "Ein ausgewählter Knowledge Pod existiert nicht mehr. Prüfe deine Auswahl und starte erneut.",
  ],
  [
    "The search model changed while the capsule was being processed. Process it again.",
    "Das Suchmodell hat sich beim Einlesen geändert. Lies den Knowledge Pod erneut ein.",
  ],
  ["A sync is running for this capsule.", "Dieser Knowledge Pod wird gerade synchronisiert."],
  ["Confirm removal of this source.", "Bestätige, dass du diese Quelle entfernen möchtest."],
  ["Confirm removal of these documents.", "Bestätige, dass du diese Dokumente entfernen möchtest."],
  [
    "Local knowledge storage is unavailable. Check the local runtime state and try again.",
    "Der Speicher der Knowledge Pods ist gerade nicht erreichbar. Versuche es noch einmal.",
  ],
  [
    "No configured embedding-capable model is available for a full re-embed. Configure the Model Gateway before refreshing this capsule.",
    NO_SEARCH_MODEL,
  ],
  [
    "No configured embedding-capable model matches this capsule. Update the Model Gateway configuration before refreshing it.",
    NO_SEARCH_MODEL,
  ],
  [
    "No configured embedding-capable model matches this capsule. Update the Model Gateway configuration before indexing it.",
    NO_SEARCH_MODEL,
  ],
  [
    "No configured embedding-capable model is available for new capsules. Configure the Model Gateway first.",
    NO_SEARCH_MODEL,
  ],
  [
    "No configured embedding model is available. Configure the Model Gateway first.",
    NO_SEARCH_MODEL,
  ],
  [
    "The embedding model your Knowledge Pods were indexed with is no longer configured. Finish the embedding-model change in the Knowledge Pods hub before you add a pod.",
    "Das Suchmodell deiner Knowledge Pods ist nicht mehr konfiguriert. Schließe zuerst unter Knowledge Pods den Wechsel des Suchmodells ab. Danach kannst du einen neuen Pod anlegen.",
  ],
  [
    "The search model of all Knowledge Pods is being changed. Finish or repeat that change in the Knowledge Pods hub first.",
    "Das Suchmodell aller Knowledge Pods wird gerade gewechselt. Schließe den Wechsel unter Knowledge Pods ab oder wiederhole ihn dort.",
  ],
  [
    "Attach at least one source to this capsule before indexing it.",
    "Füge zuerst mindestens ein Dokument oder einen Ordner hinzu.",
  ],
  [
    "Use Sync to update this Knowledge Pod from its connection.",
    "Verwende Sync, um diesen Knowledge Pod über seine Verbindung zu aktualisieren.",
  ],
  ["Indexing job was cancelled.", "Das Einlesen wurde angehalten."],
  [
    "An indexing job is already running for this capsule.",
    "Dieser Knowledge Pod wird gerade eingelesen.",
  ],
  [
    "An indexing job is already running for this Knowledge Pod.",
    "Dieser Knowledge Pod wird gerade eingelesen.",
  ],
  [
    "An indexing job for this capsule is already starting.",
    "Das Einlesen dieses Knowledge Pods startet gerade.",
  ],
  [
    "The requested resumable indexing job is no longer available.",
    "Dieses Einlesen kann nicht mehr fortgesetzt werden. Starte es neu.",
  ],
  [
    "No running indexing job was found for this capsule.",
    "Dieser Knowledge Pod wird gerade nicht eingelesen.",
  ],
  ["Source path is in a denied location and cannot be indexed.", REFUSED_FOLDER],
  ["A Local Knowledge source path is in a denied location.", REFUSED_FOLDER],
  [
    "At least one selected file is not allowed and cannot be indexed.",
    "Mindestens eine ausgewählte Datei ist gesperrt. Keiko liest sie nicht ein. Wähle eine andere Datei.",
  ],
  [
    "Source path does not exist or is not accessible.",
    "Diesen Ort gibt es nicht, oder Keiko darf ihn nicht lesen.",
  ],
  ["Source path must be an existing directory.", "Wähle einen vorhandenen Ordner."],
  [
    "One or more selected files exceed the maximum indexable file size.",
    "Mindestens eine ausgewählte Datei ist zu groß.",
  ],
  [
    "Another source in this capsule already uses that root and scope.",
    "Dieser Ordner ist in diesem Knowledge Pod bereits enthalten.",
  ],
  [
    "Capsule refresh failed. Review the capsule health diagnostics and job history for details.",
    "Das Einlesen ist fehlgeschlagen. Die Einzelheiten stehen auf der Seite des Knowledge Pods.",
  ],
  [
    "One or more Local Knowledge capsules could not be reindexed.",
    "Mindestens ein Knowledge Pod konnte nicht neu eingelesen werden.",
  ],
  ["The selected Knowledge Pod no longer exists.", NO_POD],
  ["The selected Knowledge Pod Set no longer exists.", "Dieses Pod-Set existiert nicht mehr."],
  ["The selected Knowledge Pod is being deleted.", "Dieser Knowledge Pod wird gerade gelöscht."],
  [
    "The Knowledge Pod store is unavailable, so the selection could not be checked.",
    "Der Speicher der Knowledge Pods ist nicht erreichbar. Deine Auswahl konnte nicht geprüft werden.",
  ],
  // Changing the search model
  ["A search model change is already running.", "Das Suchmodell wird bereits gewechselt."],
  ["No search model is configured.", NO_SEARCH_MODEL],
  [
    "The configured search model is already active.",
    "Das ausgewählte Suchmodell wird bereits verwendet.",
  ],
  [
    "Choose whether to process again, delete or leave each Knowledge Pod as it is.",
    DECIDE_EVERY_POD,
  ],
  [
    "The search model change was cancelled before it started.",
    "Der Wechsel des Suchmodells wurde vor dem Start abgebrochen.",
  ],
  [
    "You can process or delete pods here when they need to be processed again.",
    "Hier kannst du nur Pods neu einlesen oder löschen, die neu eingelesen werden müssen.",
  ],
  [
    "The search model changed since you chose. Review the change again.",
    "Das Suchmodell hat sich seit deiner Auswahl geändert. Prüfe den Wechsel noch einmal.",
  ],
  [
    "This search model change has already ended or was replaced by a newer one.",
    "Dieser Wechsel des Suchmodells ist bereits beendet oder wurde durch einen neueren ersetzt.",
  ],
  [
    "Wait for Knowledge Pods to finish processing before changing the search model.",
    "Einige Knowledge Pods werden gerade eingelesen. Warte, bis sie fertig sind, und wechsle danach das Suchmodell.",
  ],
  [
    "The model gateway or Knowledge Pods changed. Review the search model change again.",
    "Die Modellverbindung oder die Knowledge Pods haben sich geändert. Prüfe den Wechsel des Suchmodells noch einmal.",
  ],
  // Model roles and model checks in Settings
  [
    "The model or the Knowledge Pods changed. Review your choice again.",
    "Das Modell oder die Knowledge Pods haben sich geändert. Prüfe deine Auswahl noch einmal.",
  ],
  [
    "Restart Keiko to apply the saved gateway configuration, then review the model roles again.",
    "Starte Keiko neu, damit die gespeicherte Verbindung gilt. Prüfe danach die Modelle noch einmal.",
  ],
  ["Choose an available search model.", "Wähle ein verfügbares Suchmodell."],
  [
    "This search model needs a saved gateway connection. Configure it in Gateway Setup first.",
    "Für dieses Suchmodell fehlt eine gespeicherte Verbindung. Richte sie zuerst in der Gateway-Einrichtung ein.",
  ],
  [
    "The search model could not be verified.",
    "Das Suchmodell konnte nicht geprüft werden. Prüfe die Verbindung und versuche es noch einmal.",
  ],
  [
    "The gateway cannot offer reranker choices on this connection.",
    "Über diese Verbindung lässt sich kein Reranker auswählen.",
  ],
  [
    "Configure a saved gateway connection in Gateway Setup before choosing a reranker.",
    "Speichere zuerst eine Verbindung in der Gateway-Einrichtung. Danach kannst du einen Reranker wählen.",
  ],
  [
    "Choose a reranker the gateway currently offers.",
    "Wähle einen Reranker, den das Gateway gerade anbietet.",
  ],
  [
    "The reranker could not be verified.",
    "Der Reranker konnte nicht geprüft werden. Prüfe die Verbindung und versuche es noch einmal.",
  ],
  [
    "The retrieval model settings could not be updated.",
    "Die Auswahl der Suchmodelle konnte nicht gespeichert werden.",
  ],
  ["Configure the model gateway first.", "Richte zuerst das Modell-Gateway ein."],
  ["Configure a gateway before running readiness checks.", "Richte zuerst das Modell-Gateway ein."],
  ["No model provider is configured.", "Es ist kein Modell eingerichtet."],
  [
    "The model is deactivated, but Keiko could not update its record of activated models. Try again.",
    "Das Modell ist deaktiviert, aber Keiko konnte das nicht dauerhaft speichern. Versuche es noch einmal.",
  ],
  ["The configured model was not found.", "Dieses Modell ist nicht mehr eingerichtet."],
  ["The model's readiness check is still running.", "Das Modell wird noch geprüft."],
  // Initializing a folder as a Git repository
  ["Git is not available on this host.", "Git ist auf diesem Computer nicht verfügbar."],
  [
    "Repository initialization did not finish within the bounded execution window.",
    "Git hat zu lange gebraucht, deshalb hat Keiko abgebrochen.",
  ],
  [
    "Git refused the selected project because its ownership is unsafe.",
    "Git arbeitet nicht in diesem Ordner, weil er einem anderen Benutzer gehört.",
  ],
  [
    "The selected project could not be initialized as a Git repository.",
    "Git konnte in diesem Ordner kein Repository anlegen.",
  ],
  [
    "Repository initialization failed. Use the request support ID to inspect diagnostics.",
    "Beim Anlegen ist ein unerwarteter Fehler aufgetreten.",
  ],
  [
    "The selected project is already inside a Git repository.",
    "Dieser Ordner liegt bereits in einem Git-Repository.",
  ],
  [
    "The requested project is not a selected workspace.",
    "Dieser Ordner ist in Keiko nicht mehr verbunden.",
  ],
  // GitHub and connector pods
  ["An active app session is required.", `Deine Sitzung ist abgelaufen. ${RELOAD}`],
  ["GitHub Pod storage is unavailable.", "Der Speicher der GitHub-Pods ist nicht erreichbar."],
  [
    "The GitHub Pod changed. Reload and retry.",
    `Der GitHub-Pod hat sich inzwischen geändert. ${RELOAD}`,
  ],
  [
    "The GitHub Pod limit has been reached.",
    "Es sind keine weiteren GitHub-Pods möglich. Lösche zuerst einen, den du nicht mehr brauchst.",
  ],
  ["The GitHub Pod request was cancelled.", "Die Anfrage wurde abgebrochen."],
  [
    "The GitHub Pod request could not be completed.",
    "Der GitHub-Pod konnte nicht bearbeitet werden. Versuche es noch einmal.",
  ],
  [
    "The GitHub Pod store is busy. Retry shortly.",
    "Die GitHub-Pods werden gerade geändert. Versuche es gleich noch einmal.",
  ],
  [
    "Remove an unused connection before adding another.",
    "Es sind keine weiteren Verbindungen möglich. Entferne zuerst eine, die du nicht mehr brauchst.",
  ],
  [
    "A GitHub Pod uses this connection. Remove the Pod instead.",
    "Ein GitHub-Pod verwendet diese Verbindung. Entferne stattdessen den Pod.",
  ],
  [
    "GitHub connection storage is unavailable.",
    "Der Speicher der GitHub-Verbindungen ist nicht erreichbar.",
  ],
  [
    "The GitHub connection request could not be completed.",
    "Die GitHub-Verbindung konnte nicht bearbeitet werden. Versuche es noch einmal.",
  ],
  ["The GitHub connection request was cancelled.", "Die Anfrage wurde abgebrochen."],
  [
    "The connection changed. Reload Settings and retry.",
    `Die Verbindung hat sich inzwischen geändert. ${RELOAD}`,
  ],
  [
    "The connection store is busy. Retry shortly.",
    "Die Verbindungen werden gerade geändert. Versuche es gleich noch einmal.",
  ],
  [
    "Data Center connectors do not support sync.",
    "Verbindungen zu Jira oder Confluence Data Center lassen sich nicht abgleichen.",
  ],
  [
    "Atlassian connector sync job is not available.",
    "Dieser Abgleich mit Jira oder Confluence ist nicht mehr verfügbar.",
  ],
  // Every surface
  ["Request body exceeds the size limit.", TOO_LARGE],
  ["Request body is too large.", TOO_LARGE],
  ["Request was cancelled.", "Die Anfrage wurde abgebrochen."],
  ["Chat not found.", "Diesen Chat gibt es nicht mehr."],
  ["Message not found.", "Diese Nachricht gibt es nicht mehr."],
  ["Startup recovery is still in progress.", "Keiko startet noch. Versuche es gleich noch einmal."],
  ["The requested resource was not found.", "Das gibt es nicht mehr."],
  [
    "An unexpected error occurred.",
    "Ein unerwarteter Fehler ist aufgetreten. Versuche es noch einmal.",
  ],
]);

const PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/^Capsule not found\b/u, NO_POD],
  [/^Capsule ?set not found\b/iu, "Dieses Pod-Set existiert nicht mehr."],
  [/^Source not found\b/u, "Diese Dokumente sind in diesem Knowledge Pod nicht mehr enthalten."],
  [
    /^Knowledge Pod Set .+ references a missing Knowledge Pod\.$/u,
    "Das Pod-Set enthält einen Knowledge Pod, den es nicht mehr gibt.",
  ],
];

const UNEXPECTED_STATUS = /^The server returned an unexpected error \(HTTP (\d+)\)\. Try again\.$/u;

// The code says what kind of failure it was; the sentence is general.
const CODES: ReadonlyMap<string, string> = new Map([
  ["LK_VALIDATION", "Diese Eingabe ist nicht gültig."],
  ["LOCAL_KNOWLEDGE_CONFLICT", "Der Knowledge Pod lässt das gerade nicht zu."],
  ["LOCAL_KNOWLEDGE_UNAVAILABLE", "Der Speicher der Knowledge Pods ist gerade nicht erreichbar."],
  ["KNOWLEDGE_POD_UNAVAILABLE", "Der Knowledge Pod ist gerade nicht verfügbar."],
  ["NO_EMBEDDING_MODEL", NO_SEARCH_MODEL],
  ["EMBEDDING_UNAVAILABLE", "Das Suchmodell ist gerade nicht erreichbar."],
  ["NO_MODEL", "Es ist kein Modell eingerichtet."],
  ["NOT_FOUND", "Das gibt es nicht mehr."],
  ["CONFLICT", "Das ist im aktuellen Zustand nicht möglich."],
  ["BAD_REQUEST", "Diese Eingabe ist nicht gültig."],
  ["INVALID_REQUEST", "Diese Eingabe ist nicht gültig."],
  ["VALIDATION_FAILED", "Diese Eingabe ist nicht gültig."],
  ["PAYLOAD_TOO_LARGE", TOO_LARGE],
  ["FILE_TOO_LARGE", "Die Datei ist zu groß."],
  ["DOCUMENT_TOO_LARGE", "Das Dokument ist zu groß."],
  ["REQUEST_CANCELLED", "Die Anfrage wurde abgebrochen."],
  ["CANCELLED", "Die Anfrage wurde abgebrochen."],
  ["REQUEST_TIMEOUT", "Die Anfrage hat zu lange gedauert. Versuche es noch einmal."],
  ["TIMED_OUT", "Die Anfrage hat zu lange gedauert. Versuche es noch einmal."],
  ["DENIED", "Das ist hier nicht erlaubt."],
  ["FORBIDDEN", "Das ist hier nicht erlaubt."],
  ["POLICY_DENIED", "Das ist hier nicht erlaubt."],
  ["UNAUTHORIZED", `Deine Sitzung ist abgelaufen. ${RELOAD}`],
  ["BROWSER_SESSION_REQUIRED", `Deine Sitzung ist abgelaufen. ${RELOAD}`],
  ["FORBIDDEN_CSRF", `Deine Sitzung ist abgelaufen. ${RELOAD}`],
  ["STALE_REVISION", `Das wurde inzwischen an anderer Stelle geändert. ${RELOAD}`],
  ["BUSY", "Das wird gerade bearbeitet. Versuche es gleich noch einmal."],
  ["RATE_LIMITED", "Das waren zu viele Anfragen. Warte einen Moment und versuche es noch einmal."],
  ["STARTUP_RECOVERY_PENDING", "Keiko startet noch. Versuche es gleich noch einmal."],
  [
    "STORAGE_READ_ONLY",
    "Keiko kann nicht in den Keiko-Datenordner schreiben. Erlaube deinem Konto, dort zu schreiben, und versuche es erneut.",
  ],
  [
    "STORAGE_FULL",
    "Die Festplatte dieses Computers ist voll. Gib Speicherplatz frei und versuche es dann erneut.",
  ],
  ["ENOSPC", "Auf diesem Computer ist kein Speicherplatz mehr frei."],
  ["ENOENT", "Diese Datei oder diesen Ordner gibt es nicht mehr."],
  ["EACCES", "Keiko darf hier nicht lesen oder schreiben."],
  ["EPERM", "Keiko darf hier nicht lesen oder schreiben."],
  ["INTERNAL", "Ein unerwarteter Fehler ist aufgetreten."],
]);

const GENERAL = "Die Anfrage konnte nicht ausgeführt werden.";

// A bare status needs no translation, and callers recognise it as "the server gave no message".
const BARE_STATUS = /^(?:HTTP \d+)?$/u;
// The server asks back in the language of the question, whatever words that sentence holds.
const ANSWERED_IN_QUESTION_LANGUAGE: ReadonlySet<string> = new Set(["CLARIFICATION_NEEDED"]);
// Any other sentence that is German already.
const ALREADY_GERMAN = /[äöüß]|\b(?:nicht|wurde|werden|und|ist|kann|kein|keine)\b/iu;

function exactGermanMessage(message: string): string | undefined {
  const unexpected = UNEXPECTED_STATUS.exec(message)?.[1];
  if (unexpected !== undefined) {
    return `Ein unerwarteter Fehler ist aufgetreten (HTTP ${unexpected}). Versuche es noch einmal.`;
  }
  return SENTENCES.get(message) ?? PATTERNS.find(([pattern]) => pattern.test(message))?.[1];
}

/** The German text for a server error; the server's own sentence stays readable when it is not known. */
export function germanServerMessage(code: string, message: string): string {
  const text = message.trim();
  if (BARE_STATUS.test(text) || ANSWERED_IN_QUESTION_LANGUAGE.has(code)) return message;
  // The known sentences come first: a German pod or file name inside one does not make it German.
  const exact = exactGermanMessage(text);
  if (exact !== undefined) return exact;
  if (ALREADY_GERMAN.test(text)) return message;
  return `${CODES.get(code) ?? GENERAL} Technische Meldung: ${text}`;
}

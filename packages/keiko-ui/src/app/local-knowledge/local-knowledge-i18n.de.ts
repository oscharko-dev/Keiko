import type { LocalKnowledgeMessageCatalog } from "./local-knowledge-i18n.en";

export const DE_LOCAL_KNOWLEDGE_MESSAGES: LocalKnowledgeMessageCatalog = {
  "localKnowledge.sources.failed": "Status unbekannt",
  "localKnowledge.sources.one": "1 Quelle",
  "localKnowledge.sources.count": "{count} Quellen",
  "localKnowledge.sources.unavailable": "{count} nicht bereit",
  "localKnowledge.sources.checking": "Prüfung läuft",
  "localKnowledge.sources.connected": "Verbunden",
  "localKnowledge.sources.preview": "Fundstelle anzeigen",
  "localKnowledge.sources.changed":
    "Die Datei hat sich seit dieser Antwort geändert. Keiko kann die Stelle nicht markieren.",
  "localKnowledge.sources.page": "Seite {page}",
  "localKnowledge.sources.row": "Zeile {row}",
  "localKnowledge.sources.close": "Schließen",
  "localKnowledge.sources.original": "Original herunterladen",
  "localKnowledge.sources.large": "Das Original überschreitet die Downloadgrenze von 16 MiB.",
  "localKnowledge.sources.unknown": "Genaue Position unbekannt.",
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
  "common.dismiss": "Ausblenden",
  "localKnowledge.hub.subtitle":
    "Deine Dokumente und verbundenen Tools, bereit für Keikos Antworten. Deine Dokumente bleiben auf diesem Computer.",
  "localKnowledge.hub.create": "Pod erstellen",
  "localKnowledge.hub.createMenu": "Art des Pods",
  "localKnowledge.hub.kind.documents": "Dokumente",
  "localKnowledge.hub.kind.documents.description": "Dateien und Ordner auf diesem Computer",
  "localKnowledge.hub.kind.jira.description": "Vorgänge, live aus deinem Jira",
  "localKnowledge.hub.kind.github.description": "Repositories, live aus GitHub",
  "localKnowledge.hub.kind.collection": "Sammlung",
  "localKnowledge.hub.kind.collection.description": "Mehrere Pods gemeinsam fragen",
  "localKnowledge.hub.processing.one": "1 wird eingelesen",
  "localKnowledge.hub.processing.many": "{count} werden eingelesen",
  "localKnowledge.hub.group.documents": "Dokumente",
  "localKnowledge.hub.group.collections": "Sammlungen",
  "localKnowledge.pod.state.empty": "Leer",
  "localKnowledge.pod.state.processing": "Wird eingelesen",
  "localKnowledge.pod.state.ready": "Bereit",
  "localKnowledge.pod.state.needsProcessing": "Neu einlesen nötig",
  "localKnowledge.pod.state.connected": "Verbunden",
  "localKnowledge.pod.state.failed": "Fehlgeschlagen",
  "localKnowledge.pod.meta.empty": "Noch keine Dokumente",
  "localKnowledge.pod.meta.documents.one": "1 Dokument",
  "localKnowledge.pod.meta.documents.many": "{count} Dokumente",
  "localKnowledge.pod.meta.added": "Dokumente hinzugefügt",
  "localKnowledge.pod.meta.modelChanged": "Suchmodell geändert",
  "localKnowledge.pod.action.addDocuments": "Dokumente hinzufügen",
  "localKnowledge.pod.action.pause": "Anhalten",
  "localKnowledge.pod.action.pausing": "Wird angehalten…",
  "localKnowledge.pod.action.processNow": "Jetzt einlesen",
  "localKnowledge.pod.action.sync": "Sync starten",
  "localKnowledge.pod.action.syncing": "Sync läuft…",
  "localKnowledge.pod.action.retry": "Erneut versuchen",
  "localKnowledge.pod.action.starting": "Wird gestartet…",
  "localKnowledge.pod.action.useInChat": "Im Chat verwenden",
  "localKnowledge.pod.action.named": "{action}: {name}",
  "localKnowledge.pod.action.delete": "{name} löschen",
  "localKnowledge.pod.action.more": "Weitere Aktionen für {name}",
  "localKnowledge.pod.menu.open": "Öffnen",
  "localKnowledge.pod.menu.details": "Details",
  "localKnowledge.dock.refused":
    "Pods docken an Chats an. In der Coding Workbench wählst du sie im Konnektoren-Menü.",
  "localKnowledge.pod.menu.placeOnCanvas": "Im Arbeitsbereich platzieren",
  "localKnowledge.pod.menu.removeDocuments": "Dokumente aus dem Pod entfernen",
  "localKnowledge.pod.delete.title": "„{name}“ löschen?",
  "localKnowledge.pod.delete.gone":
    "Keiko vergisst, was es aus diesem Pod eingelesen hat. Um den Pod zurückzuholen, legst du ihn neu an und fügst die Dokumente wieder hinzu.",
  "localKnowledge.pod.delete.gone.counted.one":
    "Keiko vergisst, was es aus 1 Dokument eingelesen hat. Um den Pod zurückzuholen, legst du ihn neu an und fügst die Dokumente wieder hinzu.",
  "localKnowledge.pod.delete.gone.counted.many":
    "Keiko vergisst, was es aus {count} Dokumenten eingelesen hat. Um den Pod zurückzuholen, legst du ihn neu an und fügst die Dokumente wieder hinzu.",
  "localKnowledge.pod.delete.kept": "Deine Dateien bleiben unverändert.",
  "localKnowledge.pod.delete.keptIn": "Deine Dateien in {location} bleiben unverändert.",
  "localKnowledge.pod.delete.setGone": "Keiko entfernt die Sammlung „{name}“.",
  "localKnowledge.pod.delete.setKept": "Die Pods darin bleiben erhalten.",
  "localKnowledge.pod.delete.undo": "Das lässt sich nicht rückgängig machen.",
  "localKnowledge.pod.delete.confirm": "Pod löschen",
  "localKnowledge.pod.delete.confirmSet": "Sammlung löschen",
  "localKnowledge.pod.delete.deleting": "Wird gelöscht…",
  "localKnowledge.pod.menu.processChanges": "Änderungen einlesen",
  "localKnowledge.pod.state.line": "{state} · {documents}",
  "localKnowledge.pod.state.processingCount": "Liest {done} von {total} Dokumenten ein",
  "localKnowledge.pod.state.paused": "Angehalten",
  "localKnowledge.pod.state.interrupted": "Unterbrochen",
  "localKnowledge.pod.state.partlyRead": "Teilweise eingelesen",
  "localKnowledge.pod.action.continue": "Einlesen fortsetzen",
  "localKnowledge.pod.action.show": "Ansehen",
  "localKnowledge.pod.meta.searchModelWait":
    "Suchmodell antwortet langsam · Keiko wartet weiter ({seconds} s)",
  "localKnowledge.pod.meta.runDocument": "Dokument {current} von {total}",
  "localKnowledge.pod.meta.timeLeft": "noch etwa {duration}",
  "localKnowledge.pod.meta.pausedDone": "{done} von {total} fertig",
  "localKnowledge.pod.meta.placeKept": "Fortschritt gespeichert",
  "localKnowledge.pod.meta.interrupted": "Keiko wurde beendet · Fortschritt gespeichert",
  "localKnowledge.pod.meta.partlyRead.one":
    "{done} von {total} eingelesen · 1 Dokument nicht lesbar",
  "localKnowledge.pod.meta.partlyRead.many":
    "{done} von {total} eingelesen · {count} Dokumente nicht lesbar",
  "localKnowledge.pod.meta.partlyReadSearchModel":
    "{done} von {total} eingelesen · {count} vom Suchmodell nicht verarbeitet",
  "localKnowledge.pod.meta.failedSearchModel": "Gestoppt: Das Suchmodell ist nicht erreichbar",
  "localKnowledge.pod.meta.modelProcessingStopped":
    "Gestoppt: Das Suchmodell konnte diesen Pod nicht verarbeiten",
  "localKnowledge.pod.meta.failed": "Öffne den Pod, um den Grund zu sehen",
  "localKnowledge.pod.meta.processedToday": "eingelesen heute, {time}",
  "localKnowledge.pod.meta.processedYesterday": "eingelesen gestern, {time}",
  "localKnowledge.pod.meta.processedOn": "eingelesen am {date}, {time}",
  "localKnowledge.source.state.indexed": "Eingelesen",
  "localKnowledge.source.state.processing": "Wird eingelesen",
  "localKnowledge.source.state.pending": "Noch nicht eingelesen",
  "localKnowledge.source.state.unreadable.one": "1 Dokument nicht lesbar",
  "localKnowledge.source.state.unreadable.many": "{count} Dokumente nicht lesbar",
  "localKnowledge.source.remove": "Aus dem Pod entfernen",
  "localKnowledge.source.more": "Weitere Aktionen für {name}",
  "localKnowledge.duration.underMinute": "unter 1 Min.",
  "localKnowledge.duration.minutes": "{count} Min.",
  "localKnowledge.duration.hours": "{hours} Std.",
  "localKnowledge.duration.hoursMinutes": "{hours} Std. {minutes} Min.",
  "localKnowledge.run.region": "Fortschritt beim Einlesen",
  "localKnowledge.run.step.read": "Text lesen",
  "localKnowledge.run.step.split": "In Abschnitte teilen",
  "localKnowledge.run.step.search": "Durchsuchbar machen",
  "localKnowledge.run.pages": "{count} Seiten",
  "localKnowledge.run.pages.one": "1 Seite",
  "localKnowledge.run.pagesOf": "{done} von {total} Seiten",
  "localKnowledge.run.pagesOf.one": "{done} von 1 Seite",
  "localKnowledge.run.passages": "{count} Abschnitte",
  "localKnowledge.run.passages.one": "1 Abschnitt",
  "localKnowledge.run.searchable": "{done} von {total} · {percent} %",
  "localKnowledge.run.time": "Läuft seit {elapsed}",
  "localKnowledge.run.timeLeft": "Läuft seit {elapsed} · noch etwa {remaining}",
  "localKnowledge.run.done": "Fertig",
  "localKnowledge.run.now": "Jetzt",
  "localKnowledge.run.noteAnswering":
    "Du kannst das Fenster schließen und weiterarbeiten. Während des Einlesens antwortet dieser Pod weiter.",
  "localKnowledge.run.noteAnsweringLarge":
    "Du kannst das Fenster schließen und weiterarbeiten. Beendest du Keiko, geht es beim nächsten Start an dieser Stelle weiter. Während des Einlesens antwortet dieser Pod weiter.",
  "localKnowledge.pod.meta.keepsAnswering": "antwortet weiter",
  "localKnowledge.run.note":
    "Du kannst das Fenster schließen und weiterarbeiten. Beendest du Keiko, geht es beim nächsten Start an dieser Stelle weiter. Solange eingelesen wird, beantwortet dieser Pod noch keine Fragen.",
  "localKnowledge.add.button": "Dokumente hinzufügen",
  "localKnowledge.add.menu": "Hinzufügen aus",
  "localKnowledge.add.folder": "Ordner…",
  "localKnowledge.add.files": "Dateien…",
  "localKnowledge.add.adding": "Wird hinzugefügt…",
  "localKnowledge.add.broad.title.location": "„{folder}“ ist ein ganzer Hauptordner",
  "localKnowledge.add.broad.title.count": "„{folder}“ enthält sehr viele Dateien",
  "localKnowledge.add.broad.title.partial": "Keiko konnte „{folder}“ nur teilweise prüfen",
  "localKnowledge.add.broad.text.exact":
    "Mit allen Unterordnern sind das {count} Dateien. Soll der ganze Ordner in diesen Pod? Für einzelne Dokumente wähle lieber einen kleineren Ordner oder einzelne Dateien.",
  "localKnowledge.add.broad.text.exact.one":
    "Mit allen Unterordnern ist das {count} Datei. Soll der ganze Ordner in diesen Pod? Für einzelne Dokumente wähle lieber einen kleineren Ordner oder einzelne Dateien.",
  "localKnowledge.add.broad.text.more":
    "Mit allen Unterordnern sind das mindestens {count} Dateien. Soll der ganze Ordner in diesen Pod? Für einzelne Dokumente wähle lieber einen kleineren Ordner oder einzelne Dateien.",
  "localKnowledge.add.broad.text.more.one":
    "Mit allen Unterordnern ist das mindestens {count} Datei. Soll der ganze Ordner in diesen Pod? Für einzelne Dokumente wähle lieber einen kleineren Ordner oder einzelne Dateien.",
  "localKnowledge.add.broad.text.location":
    "Den ganzen Ordner mit allen Unterordnern zu diesem Pod hinzufügen? Für einzelne Dokumente wähle lieber einen kleineren Ordner oder einzelne Dateien.",
  "localKnowledge.add.broad.text.unknown":
    "Der Ordner ist zu groß, um seine Dateien schnell zu zählen. Soll der ganze Ordner in diesen Pod? Für einzelne Dokumente wähle lieber einen kleineren Ordner oder einzelne Dateien.",
  "localKnowledge.add.broad.confirm": "Ordner hinzufügen",
  "localKnowledge.add.empty.title": "Füge die Dokumente hinzu, zu denen du fragen willst",
  "localKnowledge.add.empty.description":
    "PDF, Word, Excel, PowerPoint, Text und mehr, bis {size} je Datei. Keiko liest sie sofort ein; deine Dateien bleiben, wo sie sind.",
  "localKnowledge.add.empty.pick": "Ordner oder einzelne Dateien",
  "localKnowledge.add.options": "Optionen",
  "localKnowledge.add.options.hint": "Name, Code-Repository",
  "localKnowledge.add.options.hintManual": "Nur bestimmte Dokumente, Name, Code-Repository",
  "localKnowledge.add.manual.add": "Hinzufügen",
  "localKnowledge.add.manual.placeholder": "Pfad zum Ordner oder zur Datei auf diesem Computer",
  "localKnowledge.add.manual.filesPlaceholder": "Eine Datei pro Zeile, z. B. Vertrag.pdf",
  "localKnowledge.add.partial": "{count} von {total} Einträgen hinzugefügt. {reason}",
  "localKnowledge.add.added.many": "{count} Ordner und Dateien",
  "localKnowledge.add.runNote":
    "Du kannst das Fenster schließen. Keiko liest weiter ein, und der Pod antwortet, sobald er bereit ist.",
  "localKnowledge.searchModel.title": "Aktiviere ein Suchmodell, um Dokumente einzulesen",
  "localKnowledge.searchModel.description":
    "Deine Dokumente bleiben hinzugefügt. Keiko liest sie ein, sobald unter Einstellungen › Modelle ein Suchmodell aktiv ist.",
  "localKnowledge.searchModel.action": "Einstellungen › Modelle öffnen",
  "localKnowledge.detail.documents.title": "Dokumente",
  "localKnowledge.detail.documents.description":
    "Keiko antwortet aus diesen Ordnern und Dateien. Dateien geändert? Wähle ⋯ › Änderungen einlesen.",
  "localKnowledge.detail.tech.title": "Technische Details",
  "localKnowledge.detail.tech.hint": "Suchmodell, Index, Einstellungen und Verlauf",
  "localKnowledge.detail.tech.model.label": "Suchmodell (Embedding)",
  "localKnowledge.detail.tech.model.same": "Wie in Einstellungen › Modelle",
  "localKnowledge.detail.tech.model.differs":
    "Anders als in Einstellungen › Modelle: unter Wartung Vektoren neu erstellen",
  "localKnowledge.detail.tech.vectors.label": "Abschnitte mit Vektoren",
  "localKnowledge.detail.tech.vectors.match": "Index und Vektoren passen zusammen",
  "localKnowledge.detail.tech.last.label": "Letztes Einlesen",
  "localKnowledge.detail.tech.row.index": "Suchmodell und Index",
  "localKnowledge.detail.tech.row.context": "Kontext beim Einlesen",
  "localKnowledge.detail.tech.row.large": "Große Dokumente",
  "localKnowledge.detail.tech.row.maintenance": "Wartung",
  "localKnowledge.detail.tech.row.jobs": "Verlauf",
  "localKnowledge.detail.tech.row.diagnostics": "Dateihinweise",
  "localKnowledge.detail.tech.row.limits": "Grenzen",
  "localKnowledge.detail.tech.row.privacy": "Datenschutz",
  "localKnowledge.detail.tech.context.off": "Aus",
  "localKnowledge.detail.tech.context.on": "An · {model}",
  "localKnowledge.detail.tech.context.defaultModel": "Standardmodell des Gateways",
  "localKnowledge.detail.tech.large.count": "{count} große Dokumente",
  "localKnowledge.detail.tech.large.count.one": "1 großes Dokument",
  "localKnowledge.detail.tech.maintenance.summary":
    "Vektoren neu erstellen · Komplett neu aufbauen · Fehlgeschlagene reparieren",
  "localKnowledge.detail.tech.jobs.none": "Noch kein Lauf",
  "localKnowledge.detail.tech.jobs.count": "{count} Läufe",
  "localKnowledge.detail.tech.jobs.count.one": "1 Lauf",
  "localKnowledge.detail.tech.diagnostics.none": "Keine",
  "localKnowledge.detail.tech.diagnostics.count": "{count} Hinweise",
  "localKnowledge.detail.tech.diagnostics.count.one": "1 Hinweis",
  "localKnowledge.detail.tech.limits.summary": "{size} je Datei · kein Zeitlimit",
  "localKnowledge.detail.tech.limits.body":
    "Eine Datei darf bis zu {size} groß sein. Große Dokumente lesen so lange, wie sie brauchen. Keiko hält nur an, wenn {minutes} Minuten lang nichts vorangeht.",
  "localKnowledge.detail.tech.privacy.summary": "Index bleibt auf diesem Computer",
  "localKnowledge.detail.partial.title.one": "1 Dokument konnte nicht gelesen werden",
  "localKnowledge.detail.partial.title.many": "{count} Dokumente konnten nicht gelesen werden",
  "localKnowledge.detail.partial.searchModel.title.one":
    "Das Suchmodell hat 1 Dokument nicht verarbeitet",
  "localKnowledge.detail.partial.searchModel.title.many":
    "Das Suchmodell hat {count} Dokumente nicht verarbeitet",
  "localKnowledge.detail.partial.searchModel.description":
    "Die Dateien selbst sind in Ordnung, die übrigen Dokumente antworten normal. Versuche es erneut, sobald das Suchmodell antwortet.",
  "localKnowledge.detail.partial.description":
    "Die übrigen Dokumente antworten normal. Die Dateihinweise unter Technische Details nennen den Grund.",
  "localKnowledge.detail.partial.needsProcessing.description":
    "Der Pod antwortet wieder, sobald er mit dem aktuellen Suchmodell eingelesen ist. Die Dateihinweise unter Technische Details nennen den Grund, warum ein Dokument nicht gelesen werden konnte.",
  "localKnowledge.detail.partial.needsProcessing.description.again":
    "Der Pod antwortet wieder, sobald er erneut eingelesen ist. Die Dateihinweise unter Technische Details nennen den Grund, warum ein Dokument nicht gelesen werden konnte.",
  "localKnowledge.detail.partial.needsProcessing.description.noModel":
    "Der Pod antwortet wieder, sobald sein Suchmodell verbunden ist. Die Dateihinweise unter Technische Details nennen den Grund, warum ein Dokument nicht gelesen werden konnte.",
  "localKnowledge.detail.partial.needsProcessing.description.interrupted":
    "Der Pod antwortet, sobald du das Einlesen fortsetzt und es fertig ist. Die Dateihinweise unter Technische Details nennen den Grund, warum ein Dokument nicht gelesen werden konnte.",
  "localKnowledge.detail.partial.needsProcessing.description.waiting":
    "Der Pod antwortet, sobald das Einlesen abgeschlossen ist. Die Dateihinweise unter Technische Details nennen den Grund, warum ein Dokument nicht gelesen werden konnte.",
  "localKnowledge.disconnect.title": "Dokumente aus dem Pod entfernen",
  "localKnowledge.disconnect.description":
    "Dokumente aus „{name}“ entfernen? Der Pod vergisst, was Keiko daraus eingelesen hat, und antwortet nicht mehr daraus. Dein Ordner und deine Dateien bleiben unverändert.",
  "localKnowledge.disconnect.confirm": "Entfernen",
  "localKnowledge.picker.loading": "Knowledge Pods werden geladen…",
  "localKnowledge.picker.loadFailed": "Knowledge Pods konnten nicht geladen werden.",
  "localKnowledge.picker.retry": "Erneut versuchen",
  "localKnowledge.picker.create": "Knowledge Pod erstellen",
  "localKnowledge.picker.notReady": "Noch nicht bereit: {names}",
  "localKnowledge.picker.label": "Knowledge-Pod-Quelle auswählen",
  "localKnowledge.picker.placeholder": "— Knowledge-Pod-Quelle wählen —",
  "localKnowledge.picker.menuTitle": "Verfügbare Knowledge-Pod-Quellen",
  "localKnowledge.picker.setOption": "{name} ({count} Pods)",
  "localKnowledge.picker.setOption.one": "{name} (1 Pod)",
  "localKnowledge.picker.setsFailed": "Knowledge Pod Sets konnten nicht geladen werden.",
  "localKnowledge.picker.manage": "Knowledge Pods erstellen oder verwalten",
  "localKnowledge.picker.state.ready": "Bereit",
  "localKnowledge.picker.state.indexing": "Wird eingelesen…",
  "localKnowledge.picker.state.error": "Fehlgeschlagen",
  "localKnowledge.node.unselected": "Knowledge Pods",
  "localKnowledge.node.manage": "Verwalten",
  "localKnowledge.state.draft": "Entwurf",
  "localKnowledge.state.indexing": "Wird eingelesen",
  "localKnowledge.state.ready": "Bereit",
  "localKnowledge.state.stale": "Neu einlesen nötig",
  "localKnowledge.state.deleting": "Wird gelöscht",
  "localKnowledge.state.error": "Fehlgeschlagen",
  "localKnowledge.readiness.ready": "Bereit",
  "localKnowledge.readiness.indexing": "Wird eingelesen",
  "localKnowledge.readiness.stale": "Neu einlesen nötig",
  "localKnowledge.readiness.degraded": "Eingeschränkt",
  "localKnowledge.readiness.unavailable": "Nicht verfügbar",
  "localKnowledge.readiness.error": "Fehlgeschlagen",
  "localKnowledge.readiness.draft": "Entwurf",
  "localKnowledge.readiness.unknown": "Unbekannt",
  "localKnowledge.set.article": "Knowledge Pod Set: {name}",
  "localKnowledge.set.podCountBadge": "{count} Pods",
  "localKnowledge.set.podCountBadge.one": "1 Pod",
  "localKnowledge.set.podCountText": "{count} Knowledge Pods",
  "localKnowledge.set.podCountText.one": "1 Knowledge Pod",
  "localKnowledge.set.readinessSummary": "Bereitschaft des Knowledge Pod Sets: {readiness}.",
  "localKnowledge.set.reasonsSummary": "Gründe: {reasons}",
  "localKnowledge.set.count.pods": "Pods",
  "localKnowledge.set.count.sources": "Quellen",
  "localKnowledge.set.count.docs": "Dokumente",
  "localKnowledge.set.count.chunks": "Chunks",
  "localKnowledge.set.count.vectors": "Vektoren",
  "localKnowledge.set.count.ready": "bereit",
  "localKnowledge.set.count.degraded": "eingeschränkt",
  "localKnowledge.set.count.unavailable": "nicht verfügbar",
  "localKnowledge.set.count.policyDenied": "durch Richtlinie gesperrt",
  "localKnowledge.set.count.indexing": "wird eingelesen",
  "localKnowledge.set.count.stale": "neu einlesen nötig",
  "localKnowledge.set.count.error": "fehlgeschlagen",
  "localKnowledge.set.count.missing": "fehlend",
  "localKnowledge.set.reason.memberDraft": "Entwurf",
  "localKnowledge.set.reason.memberIndexing": "wird eingelesen",
  "localKnowledge.set.reason.memberStale": "veraltet",
  "localKnowledge.set.reason.memberError": "fehlgeschlagen",
  "localKnowledge.set.reason.memberUnavailable": "nicht verfügbar",
  "localKnowledge.set.reason.memberDegraded": "eingeschränkt",
  "localKnowledge.set.reason.missingMember": "fehlend",
  "localKnowledge.set.reason.policyDenied": "durch Richtlinie gesperrt",
  "localKnowledge.set.reason.embeddingUnknown": "Embedding unbekannt",
  "localKnowledge.set.reason.embeddingIncompatible": "Embedding-Abweichung",
  "localKnowledge.set.reason.embeddingUnavailable": "Embedding nicht verfügbar",
  "localKnowledge.set.reason.embeddingOpaque": "Embedding nicht prüfbar",
  "localKnowledge.set.reason.noSources": "keine Quellen",
  "localKnowledge.set.reason.noVectors": "keine Vektoren",
  "localKnowledge.set.reason.futureRemoteMember": "Remote-Platzhalter",
  "localKnowledge.set.reason.futureFederatedMember": "Föderations-Platzhalter",
  "localKnowledge.set.reason.futureEphemeralMember": "Platzhalter (ephemer)",
  "localKnowledge.guidance.summary": "Hinweis zum Knowledge Pod: {label}. {description}",
  "localKnowledge.guidance.label.embeddingMismatch": "Neu einlesen nötig",
  "localKnowledge.guidance.label.embeddingUnavailable": "Embedding nicht verfügbar",
  "localKnowledge.guidance.label.reindexRecommended": "Neu einlesen empfohlen",
  "localKnowledge.guidance.label.embeddingOpaque": "Embedding nicht prüfbar",
  "localKnowledge.guidance.label.manualReady": "HTML-Handbuch",
  "localKnowledge.guidance.label.manualDegraded": "Handbuch eingeschränkt",
  "localKnowledge.guidance.label.manualIndexing": "Handbuch wird eingelesen",
  "localKnowledge.guidance.label.manualUnavailable": "Handbuch nicht verfügbar",
  "localKnowledge.guidance.label.futureMember": "Platzhalter für künftige Mitglieder",
  "localKnowledge.guidance.label.membersUnavailable": "Mitglieder nicht verfügbar",
  "localKnowledge.guidance.label.membersNotReady": "Mitglieder nicht bereit",
  "localKnowledge.guidance.label.retrievalDegraded": "Retrieval eingeschränkt",
  "localKnowledge.guidance.label.embeddingReadinessWarning": "Warnung zur Embedding-Bereitschaft",
  "localKnowledge.guidance.label.policyDenied": "Durch Richtlinie gesperrt",
  "localKnowledge.guidance.label.sealedLocalPolicy": "Versiegelte lokale Richtlinie",
  "localKnowledge.guidance.description.embeddingMismatch.pod":
    "Die semantische Suche ist für diesen Pod deaktiviert, bis er lokal neu eingelesen wird.",
  "localKnowledge.guidance.description.embeddingMismatch.set":
    "Die semantische Suche ist für betroffene Set-Mitglieder deaktiviert, bis sie lokal neu eingelesen werden.",
  "localKnowledge.guidance.description.embeddingUnavailable.pod":
    "Die semantische Suche kann unter der aktuellen lokalen Richtlinie nicht ausgeführt werden.",
  "localKnowledge.guidance.description.embeddingUnavailable.set":
    "Die semantische Suche kann für betroffene Set-Mitglieder unter der aktuellen lokalen Richtlinie nicht ausgeführt werden.",
  "localKnowledge.guidance.description.reindexRecommended.pod":
    "Die Kompatibilität ist ungeprüft; der lexikalische Fallback bleibt verfügbar.",
  "localKnowledge.guidance.description.reindexRecommended.set":
    "Die Kompatibilität ist für betroffene Set-Mitglieder ungeprüft; der lexikalische Fallback bleibt verfügbar.",
  "localKnowledge.guidance.description.embeddingOpaque.pod":
    "Die semantische Kompatibilität kann für diesen Retrieval-Raum nicht geprüft werden.",
  "localKnowledge.guidance.description.embeddingOpaque.set":
    "Die semantische Kompatibilität kann für dieses Knowledge Pod Set nicht geprüft werden.",
  "localKnowledge.guidance.description.policyDenied.pod":
    "Dieser Knowledge Pod blockiert geerdete Antwortsynthese oder die Freigabe von Rohinhalten; Keiko meldet den Zustand „durch Richtlinie gesperrt“, statt Auszüge an ein Modell zu senden.",
  "localKnowledge.guidance.description.policyDenied.set":
    "Dieses Knowledge Pod Set blockiert für betroffene Mitglieder geerdete Antwortsynthese oder die Freigabe von Rohinhalten; Keiko meldet den Zustand „durch Richtlinie gesperrt“, statt Auszüge an ein Modell zu senden.",
  "localKnowledge.guidance.description.sealedLocalPolicy.pod":
    "Externe Embedding- oder Reranking-Aufrufe sind für diesen Knowledge Pod deaktiviert; das Retrieval kann lexikalischen oder lokalen Fallback nutzen.",
  "localKnowledge.guidance.description.sealedLocalPolicy.set":
    "Externe Embedding- oder Reranking-Aufrufe sind für betroffene Set-Mitglieder deaktiviert; das Retrieval kann lexikalischen oder lokalen Fallback nutzen.",
  "localKnowledge.guidance.description.futureMember":
    "Dieses Knowledge Pod Set enthält Platzhalter für künftige Remote-, föderierte oder ephemere Mitglieder; diese sind noch keine aktiven Retrieval-Quellen.",
  "localKnowledge.guidance.description.membersUnavailable":
    "Einige Set-Mitglieder fehlen, sind fehlgeschlagen oder nicht verfügbar; das Retrieval nutzt nur verfügbare Mitglieder.",
  "localKnowledge.guidance.description.membersNotReady":
    "Einige Set-Mitglieder werden eingelesen, sind veraltet oder Entwürfe; aktualisiere oder lies sie ein, bevor du dich auf dieses Set verlässt.",
  "localKnowledge.guidance.description.retrievalDegraded":
    "Einige Set-Mitglieder haben keine Quellen, keine Vektoren oder ein eingeschränktes Einlesen; womöglich ist nur der lexikalische Fallback verfügbar.",
  "localKnowledge.guidance.description.embeddingReadinessWarning":
    "Bei einigen Set-Mitgliedern muss das Embedding geprüft werden; Keiko vergleicht keine rohen Vektor-Scores über Embedding-Räume hinweg.",
  "localKnowledge.guidance.description.manualReady":
    "Bereit für die Chat-Suche über Knowledge Pods. {counts}.",
  "localKnowledge.guidance.description.manualDegraded":
    "Der Handbuch-Abruf ist eingeschränkt; Antworten nutzen womöglich nur verfügbare Belege. {counts}.",
  "localKnowledge.guidance.description.manualIndexing":
    "Handbuch-Abruf (Status: {state}); noch nicht bereit, Belege beizusteuern.",
  "localKnowledge.guidance.description.manualUnavailable":
    "Handbuch-Abruf (Status: {state}); er darf nicht stillschweigend als leere Belegmenge gelten.",
  "localKnowledge.guidance.manualCounts": "{docs} Dok. · {chunks} Chunks · {vectors} Vektoren",
  "localKnowledge.guidance.manualState.ready": "bereit",
  "localKnowledge.guidance.manualState.indexing": "wird eingelesen",
  "localKnowledge.guidance.manualState.stale": "veraltet",
  "localKnowledge.guidance.manualState.degraded": "eingeschränkt",
  "localKnowledge.guidance.manualState.unavailable": "nicht verfügbar",
  "localKnowledge.guidance.manualState.error": "fehlgeschlagen",
  "localKnowledge.guidance.manualState.draft": "Entwurf",
  "localKnowledge.picker.sectionPods": "Knowledge Pods",
  "localKnowledge.picker.sectionSets": "Knowledge Pod Sets",
  "localKnowledge.picker.unavailablePod": "Knowledge Pod (nicht verfügbar)",
  "localKnowledge.picker.unavailableSet": "Knowledge Pod Set (nicht verfügbar)",
  "localKnowledge.scopePill.pendingPod": "Knowledge Pod",
  "localKnowledge.scopePill.pendingSet": "Knowledge Pod Set",
  "localKnowledge.scopePill.disconnect": "{label} vom Chat trennen",
  "localKnowledge.scopePill.disconnectError": "Knowledge Pod konnte nicht getrennt werden.",
  "localKnowledge.scopePill.removed": "Verbundener Knowledge Pod wurde entfernt.",
  "localKnowledge.scopePill.updated.one": "Verbundene Knowledge Pods aktualisiert: 1 Quelle.",
  "localKnowledge.scopePill.updated.other":
    "Verbundene Knowledge Pods aktualisiert: {count} Quellen.",
  "localKnowledge.picker.selectedWithState": "{name} ({state})",
  "localKnowledge.node.unavailable": "Nicht verfügbar",
  "localKnowledge.node.defaultLabel": "Knowledge Pod",
  "localKnowledge.manualRefresh.title": "Letzte Aktualisierung",
  "localKnowledge.manualRefresh.removalNote":
    "Entfernte Seiten konnten in diesem Lauf nicht erkannt werden (der Crawl hat sein Seitenlimit erreicht).",
  "localKnowledge.manualRefresh.outcome.unchanged": "Unverändert",
  "localKnowledge.manualRefresh.outcome.updated": "Aktualisiert",
  "localKnowledge.manualRefresh.outcome.partial": "Teilweise",
  "localKnowledge.manualRefresh.outcome.failed": "Fehlgeschlagen",
  "localKnowledge.manualRefresh.outcome.cancelled": "Abgebrochen",
  "localKnowledge.manualRefresh.count.addedPages": "Hinzugefügt",
  "localKnowledge.manualRefresh.count.changedPages": "Geändert",
  "localKnowledge.manualRefresh.count.removedPages": "Entfernt",
  "localKnowledge.manualRefresh.count.movedPages": "Verschoben",
  "localKnowledge.manualRefresh.count.unchangedPages": "Unverändert",
  "localKnowledge.manualRefresh.count.failedPages": "Fehlgeschlagen",
  "localKnowledge.manualRefresh.count.deniedLinks": "Abgelehnte Links",
  "localKnowledge.manualRefresh.reason.scopePreserved":
    "Die Aktualisierung hat den ursprünglich freigegebenen Handbuch-Umfang samt Limits wiederverwendet.",
  "localKnowledge.manualRefresh.reason.scopeLimitReached":
    "Die Aktualisierung hat ein Crawl-Limit erreicht; einige Seiten wurden nicht besucht.",
  "localKnowledge.manualRefresh.reason.removalDetectionSkipped":
    "Der Crawl hat sein Seitenlimit erreicht, daher konnten entfernte Seiten in diesem Lauf nicht erkannt werden.",
  "localKnowledge.manualRefresh.reason.pagesAdded": "Neue Seiten wurden entdeckt und eingelesen.",
  "localKnowledge.manualRefresh.reason.pagesChanged":
    "Vorhandene Seiten haben sich geändert und wurden neu eingelesen.",
  "localKnowledge.manualRefresh.reason.pagesRemoved":
    "Seiten, die nicht mehr erreichbar sind, wurden aus dem Pod entfernt.",
  "localKnowledge.manualRefresh.reason.pagesMoved":
    "Seiten wurden an einen neuen Ort verschoben; ihr Inhalt blieb unverändert.",
  "localKnowledge.manualRefresh.reason.pagesFailed":
    "Einige Seiten konnten nicht neu eingelesen werden und sind möglicherweise vorübergehend nicht durchsuchbar; eine spätere erfolgreiche Aktualisierung versucht es erneut.",
  "localKnowledge.manualRefresh.reason.linksDenied":
    "Einige Links wurden übersprungen, weil sie außerhalb des freigegebenen Umfangs lagen.",
  "localKnowledge.manualRefresh.reason.embeddingIncompatible":
    "Das Embedding-Modell hat sich geändert; lies das Handbuch neu ein, um seine Vektoren zu aktualisieren.",
  "localKnowledge.manualRefresh.reason.crawlEmpty":
    "Der Aktualisierungs-Crawl hat keine einlesbaren Seiten gefunden.",
  "localKnowledge.manualRefresh.reason.crawlCancelled":
    "Die Aktualisierung wurde abgebrochen. Noch nicht erreichte Seiten sind nicht betroffen; eine Seite, die in diesem Moment bereits neu eingelesen wurde, ist möglicherweise bis zu einer späteren erfolgreichen Aktualisierung vorübergehend nicht durchsuchbar.",
  "localKnowledge.manualRefresh.reason.indexFailed":
    "Das Einlesen ist bei der Aktualisierung fehlgeschlagen. Seiten, die zum Zeitpunkt des Fehlers neu eingelesen wurden, sind möglicherweise vorübergehend nicht durchsuchbar, bis eine spätere erfolgreiche Aktualisierung sie repariert.",
  "localKnowledge.create.title": "Neuer Knowledge Pod",
  "localKnowledge.create.description": "Benenne diesen Knowledge Pod.",
  "localKnowledge.create.nameLabel": "Name",
  "localKnowledge.create.validation.nameRequired":
    "Der Anzeigename des Knowledge Pod ist erforderlich.",
  "localKnowledge.create.creating": "Wird erstellt…",
  "localKnowledge.create.submit": "Pod erstellen",
  "localKnowledge.overview.backToWorkspace": "Zurück zum Arbeitsbereich",
  "localKnowledge.overview.backToPods": "Alle Pods",
  "localKnowledge.overview.backToPods.aria": "Zurück zu allen Knowledge Pods",
  "localKnowledge.overview.sectionLabel": "Knowledge Pods",
  "localKnowledge.overview.emptyTitle": "Noch keine Knowledge Pods",
  "localKnowledge.overview.emptyBody":
    "Erstelle einen Knowledge Pod, um Fragen zu deinen Dokumenten zu stellen.",
  "localKnowledge.overview.createFirst": "Ersten Knowledge Pod erstellen",
  "localKnowledge.overview.loadingPods": "Knowledge Pods werden geladen…",
  "localKnowledge.overview.podList": "Knowledge Pod-Liste",
  "localKnowledge.overview.combineDisabledHint":
    "Erstelle zuerst einen Pod; eine Sammlung fragt mehrere Pods gemeinsam.",
  "localKnowledge.overview.retryLoadingPods": "Knowledge Pods erneut laden",
  "localKnowledge.set.createTitle": "Knowledge Pod Set erstellen",
  "localKnowledge.set.nameLabel": "Name des Knowledge Pod Set",
  "localKnowledge.set.membersLegend": "Knowledge Pods ({selected}/{max})",
  "localKnowledge.set.emptyMembers": "Keine Knowledge Pods zum Kombinieren verfügbar.",
  "localKnowledge.set.selectableMembers": "Auswählbare Knowledge Pods",
  "localKnowledge.set.validation.nameRequired": "Der Name des Knowledge Pod Set ist erforderlich.",
  "localKnowledge.set.validation.selectionRequired":
    "Wähle mindestens einen Knowledge Pod zum Kombinieren aus.",
  "localKnowledge.set.validation.tooMany":
    "Ein Knowledge Pod Set kann höchstens {count} Knowledge Pods enthalten.",
  "localKnowledge.set.submit": "Knowledge Pod Set erstellen",
  "localKnowledge.set.list": "Knowledge Pod Set-Liste",
  "localKnowledge.set.dragSet": "Knowledge Pod Set {name} in den Arbeitsbereich ziehen",
  "localKnowledge.set.dragSetTitle":
    "In den Arbeitsbereich ziehen, um eine Knowledge Pod Set-Karte zu erstellen",
  "localKnowledge.row.article": "Knowledge Pod: {name}",
  "localKnowledge.row.dragJiraPod": "Jira Pod {name} in den Arbeitsbereich ziehen",
  "localKnowledge.row.openPod": "Knowledge Pod {name} öffnen",
  "localKnowledge.row.openPodTitle":
    "Pod öffnen. In den Arbeitsbereich ziehen, um ihn als Karte abzulegen.",
  "localKnowledge.overview.listRegion": "Alle Pods",
  "localKnowledge.pod.useInChat.processing":
    "Verfügbar, sobald das Einlesen fertig ist. Bis dahin beantwortet dieser Pod keine Fragen.",
  "localKnowledge.pod.useInChat.interrupted":
    "Verfügbar, sobald du das Einlesen fortsetzt und es fertig ist. Bis dahin beantwortet dieser Pod keine Fragen.",
  "localKnowledge.pod.useInChat.notReady": "Verfügbar, sobald der Pod bereit ist.",
  "localKnowledge.detail.sources.kind.folder": "Ordner",
  "localKnowledge.detail.sources.kind.files": "Dateien",
  "localKnowledge.detail.sources.kind.repository": "Code-Repository",
  "localKnowledge.error.api": "Etwas ist schiefgelaufen. Versuche es erneut. ({code})",
  "localKnowledge.runError.searchModelUnreachable":
    "Das Suchmodell war nicht erreichbar. Bereits eingelesene Dokumente bleiben erhalten. Starte das Einlesen erneut, sobald das Modell antwortet.",
  "localKnowledge.runError.searchModelRefused":
    "Das Suchmodell hat den Text nicht verarbeitet. Prüfe das Modell unter „Einstellungen › Modelle“ und versuche es erneut.",
  "localKnowledge.runError.searchModelChanged":
    "Das Suchmodell wurde während des Einlesens geändert. Lies den Pod erneut ein, damit er das aktuelle Modell verwendet.",
  "localKnowledge.runError.searchModelChangeRunning":
    "Das Suchmodell wurde gerade für alle Pods gewechselt. Lies diesen Pod erneut ein, sobald der Wechsel beendet ist.",
  "localKnowledge.runError.previousIndexKept":
    "Der Pod konnte nicht auf das aktuelle Suchmodell umgestellt werden. Er behält seinen bisherigen Stand. Lies ihn erneut ein.",
  "localKnowledge.runError.majorityFailed":
    "Mehr Dokumente sind fehlgeschlagen als eingelesen wurden. Die Dateihinweise unter „Technische Details“ nennen den Grund.",
  "localKnowledge.runError.interrupted":
    "Keiko wurde während des Einlesens beendet. Lies den Pod erneut ein, um fortzufahren.",
  "localKnowledge.runError.cancelled": "Das Einlesen wurde angehalten.",
  "localKnowledge.runError.sourceMissing":
    "Der Ordner oder die Datei existiert nicht mehr oder lässt sich nicht öffnen. Verbinde die Quelle neu.",
  "localKnowledge.runError.sourceRefused":
    "Keiko darf diesen Ort nicht lesen. Wähle einen anderen Ordner oder eine andere Datei.",
  "localKnowledge.runError.entryOutside":
    "Der gewählte Ordner oder eine Verknüpfung darin führt an einen Ort, den Keiko von hier aus nicht lesen darf. Dort wurde nichts gelesen. Füge einen Ordner hinzu, den Keiko lesen darf, wenn du den Inhalt brauchst.",
  "localKnowledge.runError.policyDenied":
    "Die Regeln dieses Pods erlauben nicht, dass ein Modell seine Inhalte verarbeitet.",
  "localKnowledge.runError.unreadable":
    "Ein Dokument ließ sich nicht öffnen. Prüfe, ob es noch existiert und ob du es lesen darfst.",
  "localKnowledge.runError.oversized":
    "Ein Dokument oder sein entpackter Inhalt ist größer, als Keiko verarbeiten kann. Teile es in kleinere Dokumente auf und lies den Pod dann erneut ein.",
  "localKnowledge.runError.unsupported": "Ein Dokument hat ein Format, das Keiko nicht lesen kann.",
  "localKnowledge.runError.brokenPdf":
    "Keiko konnte diese PDF-Datei nicht lesen. Prüfe, ob sie sich öffnen lässt, und versuche es erneut.",
  "localKnowledge.runError.diskFull": "Gib Speicherplatz frei und versuche es erneut.",
  "localKnowledge.runError.page":
    "Keiko konnte diese Seite nicht lesen. Prüfe das Originaldokument.",
  "localKnowledge.runError.notParsed":
    "Der Text eines Dokuments ließ sich nicht lesen. Die Datei ist möglicherweise beschädigt.",
  "localKnowledge.runError.documentInternal":
    "Ein Dokument hat einen unerwarteten Fehler ausgelöst und wurde nicht eingelesen. Die übrigen Dokumente sind nicht betroffen.",
  "localKnowledge.runError.encrypted":
    "Ein Dokument ist geschützt (Passwort oder Zertifikat) oder in einem alten Office-Format gespeichert. Speichere es ohne Schutz oder in einem aktuellen Format und lies den Pod dann erneut ein.",
  "localKnowledge.runError.internal":
    "Das Einlesen wurde durch einen unerwarteten Fehler beendet. Die bisher eingelesenen Dokumente bleiben erhalten. Versuche es erneut. Tritt der Fehler wieder auf, exportiere einen Supportbericht.",
  "localKnowledge.runError.limit":
    "Eine Größengrenze wurde erreicht. Teile den Ordner oder das Dokument in kleinere Teile auf.",
  "localKnowledge.runError.contextModel":
    "Das Kontextmodell hat nicht geantwortet. Prüfe es unter „Einstellungen › Modelle“ und versuche es erneut.",
  "localKnowledge.runError.notSaved":
    "Das Ergebnis konnte nicht gespeichert werden. Prüfe, ob noch Speicherplatz frei ist, und versuche es erneut.",
  "localKnowledge.runError.other":
    "Das Einlesen wurde durch einen unerwarteten Fehler beendet. Versuche es erneut.",
  "localKnowledge.compatibility.noGateway":
    "Es ist keine Modellverbindung eingerichtet. Verbinde unter „Einstellungen › Modelle“ ein Suchmodell. Der Pod antwortet wieder, sobald das aktuelle Suchmodell verbunden ist. Ist er noch mit einem früheren eingelesen, muss er erneut eingelesen werden.",
  "localKnowledge.compatibility.noModel":
    "Es ist kein Suchmodell aktiv. Aktiviere unter „Einstellungen › Modelle“ eines, bevor du diesen Pod einliest.",
  "localKnowledge.compatibility.modelChanged":
    "Der Pod wurde mit einem anderen Suchmodell eingelesen als dem jetzt aktiven. Lies ihn erneut ein.",
  "localKnowledge.compatibility.notASearchModel":
    "Das Modell, mit dem dieser Pod eingelesen wurde, ist eingerichtet, aber nicht als Suchmodell.",
  "localKnowledge.compatibility.endpointChanged":
    "Die Verbindung des Suchmodells hat sich geändert. Lies den Pod erneut ein.",
  "localKnowledge.compatibility.label.ready": "Das Suchmodell des Pods ist eingerichtet",
  "localKnowledge.compatibility.label.noGateway": "Keine Modellverbindung eingerichtet",
  "localKnowledge.compatibility.label.noModel": "Kein Suchmodell aktiv",
  "localKnowledge.compatibility.label.notConfigured":
    "Das Suchmodell des Pods ist nicht mehr eingerichtet",
  "localKnowledge.compatibility.label.notASearchModel":
    "Das Modell des Pods ist nicht als Suchmodell eingerichtet",
  "localKnowledge.compatibility.label.endpointChanged":
    "Die Verbindung des Suchmodells hat sich geändert",
  "localKnowledge.compatibility.label.notActive": "Jetzt ist ein anderes Suchmodell aktiv",
  "localKnowledge.compatibility.label.unnamed": "Keine Einzelheiten verfügbar",
  "localKnowledge.contextual.source.pod": "dieser Pod",
  "localKnowledge.contextual.source.environment": "Umgebungsvariable",
  "localKnowledge.contextual.source.default": "Standard",
  "localKnowledge.contextual.source.unknown": "unbekannt",
  "localKnowledge.contextual.disabled": "Kontextuelles Retrieval ist aus.",
  "localKnowledge.contextual.ready":
    "Kontextuelles Retrieval ist an und gilt ab dem nächsten Einlesen.",
  "localKnowledge.contextual.rebuildRequired":
    "Die Einstellungen für kontextuelles Retrieval wurden geändert. Baue den Pod vollständig neu auf, damit er sie verwendet.",
  "localKnowledge.contextual.degraded":
    "Das Kontextmodell ist nicht verfügbar. Bis es antwortet, wird der Pod ohne zusätzlichen Kontext eingelesen.",
  "localKnowledge.contextual.unavailable":
    "Das Kontextmodell ist nicht verfügbar und der strikte Modus ist an. Der Pod kann erst eingelesen werden, wenn das Modell eingerichtet ist.",
  "localKnowledge.staleReason.stale":
    "Der Pod ist nicht mehr aktuell und sollte erneut eingelesen werden.",
  "localKnowledge.staleReason.error": "Der letzte Lauf endete mit Fehlern.",
  "localKnowledge.detail.partial.modelChanged.title":
    "Das Suchmodell wurde während des Einlesens geändert",
  "localKnowledge.detail.partial.modelChanging.title": "Das Suchmodell wurde gerade gewechselt",
  "localKnowledge.detail.partial.earlierModel.title": "Dieser Pod muss neu eingelesen werden",
  "localKnowledge.detail.partial.failed.title": "Einlesen fehlgeschlagen",
  "localKnowledge.detail.partial.modelChanged.description.one":
    "1 Dokument wurde nicht eingelesen. Lies den Pod erneut ein, damit er mit dem aktuellen Modell antwortet.",
  "localKnowledge.detail.partial.modelChanged.description.many":
    "{count} Dokumente wurden nicht eingelesen. Lies den Pod erneut ein, damit er mit dem aktuellen Modell antwortet.",
  "localKnowledge.detail.partial.modelChanged.description.current":
    "Der Pod antwortet mit dem aktuellen Modell. Lies ihn erneut ein, wenn sich seine Dokumente seitdem geändert haben.",
  "localKnowledge.detail.partial.modelChanged.description.none":
    "Lies den Pod erneut ein, damit er mit dem aktuellen Modell antwortet.",
  "localKnowledge.source.state.notProcessed.one": "1 Dokument nicht eingelesen",
  "localKnowledge.source.state.notProcessed.many": "{count} Dokumente nicht eingelesen",
  "localKnowledge.failed.load": "Der Pod konnte nicht geladen werden",
  "localKnowledge.failed.loadList": "Deine Pods konnten nicht geladen werden",
  "localKnowledge.failed.refresh": "Die Ansicht konnte nicht aktualisiert werden",
  "localKnowledge.failed.create": "Der Pod konnte nicht erstellt werden",
  "localKnowledge.failed.createSet": "Das Knowledge Pod Set konnte nicht erstellt werden",
  "localKnowledge.sync.failed.title": "Der Sync von „{name}“ ist fehlgeschlagen",
  "localKnowledge.sync.refused.title": "Der Sync von „{name}“ konnte nicht gestartet werden",
  "localKnowledge.sync.paused.title": "Sync für „{name}“ pausiert",
  "localKnowledge.sync.paused.description": "Du kannst den Sync jederzeit erneut starten.",
  "localKnowledge.sync.modelChangeOpen.description":
    "Schließe den Suchmodellwechsel in Knowledge Pods ab, wiederhole oder verwirf ihn. Starte dann den Sync erneut.",
  "localKnowledge.sync.incomplete.title": "Der Sync von „{name}“ ist unvollständig",
  "localKnowledge.sync.statusUnavailable.title": "Sync-Status für „{name}“ ist nicht verfügbar",
  "localKnowledge.sync.statusUnavailable.description":
    "Keiko konnte den Sync-Status nicht lesen. Die verfügbaren Dokumente stehen im Pod.",
  "localKnowledge.sync.running.title": "„{name}“ wird bereits synchronisiert",
  "localKnowledge.sync.running.description":
    "Keiko führt je Pod einen Sync zur selben Zeit aus. Starte ihn erneut, sobald dieser beendet ist.",
  "localKnowledge.sync.noConnection.title": "„{name}“ lässt sich nicht mehr synchronisieren",
  "localKnowledge.sync.noConnection.description":
    "Die Verbindung, über die dieser Pod synchronisiert wurde, gibt es nicht mehr. Ein Sync über eine neue Verbindung legt einen neuen Pod an.",
  "localKnowledge.failed.action": "Die Aktion wurde nicht abgeschlossen",
  "localKnowledge.failed.resume": "Das Einlesen konnte nicht fortgesetzt werden",
  "localKnowledge.failed.settings": "Die Einstellungen konnten nicht gespeichert werden",
  "localKnowledge.failed.rename": "Der Name konnte nicht gespeichert werden",
  "localKnowledge.failed.add": "Die Dokumente konnten nicht hinzugefügt werden",
  "localKnowledge.failed.reconnect": "Die Quelle konnte nicht neu verbunden werden",
  "localKnowledge.failed.pause": "Das Einlesen konnte nicht pausiert werden",
  "localKnowledge.failed.remove": "Der Pod konnte nicht gelöscht werden",
  "localKnowledge.failed.manual": "Das Handbuch konnte nicht aktualisiert werden",
  "localKnowledge.error.unreachable":
    "Keiko hat nicht geantwortet. Prüfe, ob Keiko noch läuft, und versuche es erneut.",
  "localKnowledge.error.searchModelChangeOpen":
    "Der Wechsel des Suchmodells für alle Pods war noch offen. Schließe ihn unter Knowledge Pods ab, wiederhole ihn oder verwirf ihn dort. Lies diesen Pod erneut ein, sobald der Wechsel beendet ist.",
  "localKnowledge.error.unexpected": "Ein unerwarteter Fehler ist aufgetreten.",
  "localKnowledge.nativeDialog.busy":
    "Es ist bereits ein nativer Dialog geöffnet. Schließe ihn zuerst.",
  "localKnowledge.nativeDialog.unavailable":
    "Native Dialoge sind auf dieser Plattform nicht verfügbar. Gib den Pfad manuell ein.",
  "localKnowledge.nativeDialog.partialSelection.singular":
    "{count} ausgewähltes Element konnte nicht hinzugefügt werden und wurde übersprungen.",
  "localKnowledge.nativeDialog.partialSelection.plural":
    "{count} ausgewählte Elemente konnten nicht hinzugefügt werden und wurden übersprungen.",
  "localKnowledge.detail.loading": "Knowledge Pod wird geladen…",
  "localKnowledge.detail.pageLabel": "Knowledge Pod-Detailansicht",
  "localKnowledge.detail.noSelection":
    "Kein Knowledge Pod ausgewählt. Öffne einen im Fenster Knowledge Pods.",
  "localKnowledge.detail.notFound": "Dieser Knowledge Pod existiert nicht mehr. Wähle „Alle Pods“.",
  "localKnowledge.detail.retryLoad": "Knowledge Pod erneut laden",
  "localKnowledge.detail.routeError.title":
    "Bei dieser Knowledge-Pod-Seite ist ein Fehler aufgetreten",
  "localKnowledge.detail.routeError.body":
    "Die Seite konnte nicht dargestellt werden. Dein Knowledge Pod und dessen Daten sind davon nicht betroffen.",
  "localKnowledge.detail.routeError.retry": "Erneut versuchen",
  "localKnowledge.detail.backToLocalKnowledge": "Zurück zu Knowledge Pods",
  "localKnowledge.detail.documentCounts": "Dokumentzählung",
  "localKnowledge.detail.rows.showMore": "{count} weitere {noun} anzeigen",
  "localKnowledge.detail.rows.showMore.diagnostic": "Eine weitere Diagnose anzeigen",
  "localKnowledge.detail.rows.showMore.job": "Einen weiteren Job anzeigen",
  "localKnowledge.detail.rows.showFewer": "Weniger {noun} anzeigen",
  "localKnowledge.detail.rows.diagnostics": "Diagnosen",
  "localKnowledge.detail.rows.jobs": "Jobs",
  "localKnowledge.detail.rename.formLabel": "Knowledge Pod umbenennen",
  "localKnowledge.detail.rename.displayName": "Anzeigename",
  "localKnowledge.detail.rename.description": "Beschreibung",
  "localKnowledge.detail.rename.nameRequired": "Der Anzeigename ist erforderlich.",
  "localKnowledge.detail.rename.button": "Umbenennen",
  "localKnowledge.detail.rename.buttonFor": "Knowledge Pod {name} umbenennen",
  "localKnowledge.detail.rebind.button": "Ordner neu wählen",
  "localKnowledge.detail.rebind.repositoryRoot": "Neuer Repository-Stamm",
  "localKnowledge.detail.rebind.sharedRoot": "Neuer gemeinsamer Stammordner",
  "localKnowledge.detail.rebind.folderRoot": "Neuer Ordnerstamm",
  "localKnowledge.detail.rebind.chooseRoot": "Neuen Stammordner auswählen",
  "localKnowledge.detail.rebind.save": "Stamm speichern",
  "localKnowledge.detail.rebind.saving": "Verbinde neu…",
  "localKnowledge.detail.connect.region": "Quelle verbinden",
  "localKnowledge.detail.connect.chooseFiles": "Dokumente für diesen Knowledge Pod auswählen",
  "localKnowledge.detail.connect.chooseFolder": "Ordner für diesen Knowledge Pod auswählen",
  "localKnowledge.detail.connect.filter.documents": "PDF-, Word-, Excel- und PowerPoint-Dateien",
  "localKnowledge.detail.connect.filter.structuredData": "Tabellen und strukturierte Daten",
  "localKnowledge.detail.connect.filter.textDocuments": "Text und Markdown",
  "localKnowledge.detail.connect.filter.webDocuments": "Webdokumente",
  "localKnowledge.detail.connect.filter.scripts": "Skripte",
  "localKnowledge.detail.connect.filter.sourceCode": "Quellcode",
  "localKnowledge.detail.connect.filter.configuration": "Konfigurationsdateien",
  "localKnowledge.detail.connect.sourcePath": "Ordner oder Datei",
  "localKnowledge.detail.connect.displayName": "Anzeigename (optional)",
  "localKnowledge.detail.connect.displayNamePlaceholder":
    "Wird sicher aus der ausgewählten Quelle abgeleitet",
  "localKnowledge.detail.connect.specificFiles": "Nur bestimmte Dokumente einlesen",
  "localKnowledge.detail.connect.repositoryMode": "Als Code-Repository verbinden",
  "localKnowledge.detail.connect.repositoryFilesDisabledNote":
    "Die Auswahl einzelner Dokumente ist im Repository-Modus nicht verfügbar. Das gesamte Repository wird als eine Code-Quelle verbunden.",
  "localKnowledge.detail.connect.connected": "Hinzugefügt: {source}.",
  "localKnowledge.detail.help.sourcePath":
    "Dieser Pfad zeigt Keiko, wo die ausgewählte Quelle auf diesem Gerät liegt. Keiko liest nur die verbundene Quelle ein.",
  "localKnowledge.detail.help.sourceDisplayName":
    "Lege optional einen Namen für diese Quelle fest. Ohne Eingabe leitet Keiko einen sicheren Namen aus der ausgewählten Quelle ab.",
  "localKnowledge.detail.help.specificFiles":
    "Nutze das, wenn aus einem Ordner nur bestimmte Dokumente in den Knowledge Pod sollen. Jede Zeile steht für ein Dokument unterhalb des Quellpfads.",
  "localKnowledge.detail.help.repositoryMode":
    "Verbindet diese Quelle als Code-Repository statt als Dokumentordner. Keiko nutzt dann code-bewusstes Chunking, Zitate mit Datei- und Zeilenangabe sowie eine schnelle inkrementelle Aktualisierung anhand der Git-Änderungen. Nicht gemeinsam mit der Auswahl einzelner Dokumente verfügbar.",
  "localKnowledge.detail.help.indexNow":
    "Startet das Einlesen. Keiko liest die Quelle, extrahiert Text und bereitet ihn für spätere Antworten vor.",
  "localKnowledge.detail.help.maintenance":
    "Diese Aktionen sind für Wartung und Fehlerbehebung. Du kannst die Dokumente für das aktuelle Suchmodell neu einlesen, alles neu aufbauen oder nicht gelesene Dokumente erneut versuchen.",
  "localKnowledge.detail.help.actionReembed":
    "Erstellt die Such-Fingerabdrücke mit dem aktuellen Embedding-Modell neu. Sinnvoll, wenn das Embedding-Modell gewechselt wurde.",
  "localKnowledge.detail.help.actionRebuild":
    "Verarbeitet alle Quellen von Anfang an. Nutze das, wenn Einlese-Einstellungen geändert wurden oder Ergebnisse unvollständig wirken.",
  "localKnowledge.detail.help.actionRepair":
    "Versucht Dokumente erneut, die beim Einlesen fehlgeschlagen sind. Bereits erfolgreiche Dokumente bleiben erhalten.",
  "localKnowledge.detail.help.actionDelete":
    "Löscht den lokalen Index dieses Knowledge Pod. Die Dateien auf deinem Gerät werden nicht gelöscht.",
  "localKnowledge.detail.help.indexStatus":
    "Der Indexstatus zeigt, ob Keiko die verbundenen Quellen bereits verarbeitet hat und ob dieser Knowledge Pod für die Suche bereit ist.",
  "localKnowledge.detail.help.indexedDocuments":
    "Zeigt, wie viele Dokumente Keiko lesen und in den Index aufnehmen konnte. Fehlgeschlagene Dokumente benötigen Aufmerksamkeit. An einem nicht eingelesenen Dokument liegt es nicht: Lies den Pod erneut ein, sobald das Suchmodell funktioniert.",
  "localKnowledge.detail.help.vectors":
    "Vektoren sind Such-Fingerabdrücke für Textabschnitte. Damit findet Keiko passende Inhalte nach Bedeutung, nicht nur nach exakten Wörtern.",
  "localKnowledge.detail.help.latestJob":
    "Der letzte Job ist der zuletzt gestartete Einlese-Lauf. Er zeigt, ob Keiko noch arbeitet, fertig ist oder mit einem Fehler gestoppt hat.",
  "localKnowledge.detail.help.discoveryProgress":
    "Discovery bedeutet, dass Keiko Dokumente in der Quelle findet und prüft. Das ist die Vorstufe, bevor Inhalte wirklich suchbar sind.",
  "localKnowledge.detail.help.retrievalCoverage":
    "Zeigt den Anteil der eingelesenen Chunks mit Vektoren. Die Dokumentanzahl weist fehlgeschlagene und übersprungene Dateien separat aus.",
  "localKnowledge.detail.help.indexMessage":
    "Diese Meldung zeigt, bei welchen Dokumenten oder Vektoren Handlungsbedarf besteht.",
  "localKnowledge.detail.help.advanced":
    "Hier siehst du, wann Keiko die Dokumente verarbeitet hat, welches Suchmodell es nutzt und ob der Suchindex bereit ist.",
  "localKnowledge.detail.help.embeddingSection":
    "Embeddings übersetzen Text in Such-Fingerabdrücke. Dieser Bereich prüft, ob ältere und neue Fingerabdrücke noch zusammenpassen.",
  "localKnowledge.detail.help.pinnedModel":
    "Das fixierte Modell hat die vorhandenen Such-Fingerabdrücke erstellt. Dadurch bleibt nachvollziehbar, womit ältere Indexdaten entstanden sind.",
  "localKnowledge.detail.help.currentModel":
    "Das aktuelle Modell würde Keiko jetzt für neue oder neu aufgebaute Suchdaten verwenden.",
  "localKnowledge.detail.help.compatibility":
    "Kompatibel bedeutet, dass alte und neue Such-Fingerabdrücke zuverlässig vergleichbar sind. Wenn nicht, sollten die Vektoren neu erstellt werden.",
  "localKnowledge.detail.help.embeddingMessage":
    "Diese Meldung erklärt, ob die Embedding-Konfiguration bereit ist oder Aufmerksamkeit braucht.",
  "localKnowledge.detail.help.contextualRetrieval":
    "Kontextuelles Retrieval kann jedem Textabschnitt beim Einlesen eine kurze Einordnung hinzufügen. Das kann spätere Antworten verbessern, benötigt aber zusätzliche Modellaufrufe.",
  "localKnowledge.detail.help.contextStatus":
    "Zeigt, ob kontextuelles Retrieval bereit, deaktiviert oder ein Neuaufbau erforderlich ist.",
  "localKnowledge.detail.help.contextModel":
    "Zeigt, welches Chatmodell den Zusatzkontext erzeugt. Ohne eigenes Modell nutzt Keiko den Gateway-Standard.",
  "localKnowledge.detail.help.contextStale":
    "Veraltete Kontext-Chunks sind Abschnitte, deren Zusatzkontext nicht mehr zu den aktuellen Einstellungen passt. Ein Neuaufbau aktualisiert sie.",
  "localKnowledge.detail.help.contextEnable":
    "Aktiviert kontextuelles Retrieval für künftige Einlese-Läufe. Vorhandene Daten ändern sich erst nach einem Neuaufbau.",
  "localKnowledge.detail.help.contextModelInput":
    "Optionale Modell-ID für die Kontext-Erzeugung. Lasse das Feld leer, um den Gateway-Standard zu verwenden.",
  "localKnowledge.detail.help.contextStrict":
    "Im strikten Modus stoppt das Einlesen, wenn kein Kontext erzeugt werden kann. Lasse ihn aus, wenn Keiko mit einem Fallback weiterarbeiten soll.",
  "localKnowledge.detail.help.contextGeneratedLimit":
    "Begrenzt die Länge des erzeugten Kontexts pro Textabschnitt, damit der Index kompakt bleibt.",
  "localKnowledge.detail.help.contextDocumentLimit":
    "Begrenzt, wie viel Dokumenttext zur Kontext-Erzeugung für einen Abschnitt verwendet werden darf.",
  "localKnowledge.detail.help.contextSave":
    "Speichert diese Retrieval-Einstellungen. Baue den Knowledge Pod danach neu auf, damit vorhandene Abschnitte die neuen Einstellungen nutzen.",
  "localKnowledge.detail.help.rebind":
    "Nutze das, wenn der Ordner verschoben wurde. Der Pod behält ihn und nutzt den neuen Ort.",
  "localKnowledge.detail.help.overview":
    "Der Überblick zeigt Grundeinstellungen und Gesundheitsinformationen zu diesem Knowledge Pod.",
  "localKnowledge.detail.help.overviewStatus":
    "Zeigt den Lebenszyklusstatus des Knowledge Pod, zum Beispiel Entwurf, wird eingelesen oder bereit.",
  "localKnowledge.detail.help.overviewEmbeddingModel":
    "Zeigt, welches Embedding-Modell mit den Suchdaten dieses Knowledge Pod verbunden ist.",
  "localKnowledge.detail.help.overviewStorage":
    "Zeigt, wie viel lokaler Speicher durch die Indexdaten aktuell belegt wird.",
  "localKnowledge.detail.help.overviewUnsupported":
    "Listet Dokumente, die Keiko mit den verfügbaren Parsern nicht verarbeiten konnte.",
  "localKnowledge.detail.help.overviewLastIndexed":
    "Zeigt, wann Keiko diesen Knowledge Pod zuletzt vollständig verarbeitet hat.",
  "localKnowledge.detail.help.overviewVectorCompatible":
    "Zeigt, ob die vorhandenen Such-Fingerabdrücke noch zur aktuellen Embedding-Konfiguration passen.",
  "localKnowledge.detail.help.overviewStaleReasons":
    "Listet Gründe, warum dieser Knowledge Pod eine Aktualisierung, einen Neuaufbau oder neue Vektoren benötigen kann.",
  "localKnowledge.detail.help.overviewNextSteps":
    "Zeigt konkrete nächste Schritte, wenn einzelne Dokumente nicht eingelesen werden konnten.",
  "localKnowledge.detail.help.privacy":
    "Diese Hinweise erklären, was lokal bleibt und wann Keiko das konfigurierte Model Gateway nutzen kann.",
  "localKnowledge.detail.help.diagnostics":
    "Diagnosen zeigen Verarbeitungsprobleme, ohne Rohtext aus Dokumenten offenzulegen. Sie erklären, warum manche Dokumente Aufmerksamkeit brauchen.",
  "localKnowledge.detail.help.diagnosticRow":
    "Eine Diagnose beschreibt ein wiederkehrendes Verarbeitungsproblem, zum Beispiel eine unlesbare Seite oder ein nicht unterstütztes Format.",
  "localKnowledge.detail.help.jobs":
    "Die Job-Historie listet frühere Einlese-Läufe. Sie zeigt, wann Daten verarbeitet wurden und ob ein Lauf fehlgeschlagen ist.",
  "localKnowledge.detail.help.jobRow":
    "Eine Job-Zeile zeigt einen Einlese-Lauf mit Status, Zeitraum, Dauer und Dokumentzählung.",
  "localKnowledge.detail.help.largeDocuments":
    "Große Dokumente werden in Etappen verarbeitet, damit Keiko fortsetzen kann, statt von vorne zu beginnen.",
  "localKnowledge.detail.help.largeDocumentRow":
    "Diese Zeile zeigt Phase und Abdeckung für ein großes Dokument.",
  "localKnowledge.detail.help.largeResume":
    "Setzt die Verarbeitung großer Dokumente dort fort, wo Keiko sicher weitermachen kann.",
  "localKnowledge.detail.actions.group": "Aktionen für Knowledge Pod {name}",
  "localKnowledge.detail.actions.maintenance": "Wartung",
  "localKnowledge.detail.actions.index.button": "Jetzt einlesen",
  "localKnowledge.detail.actions.index.aria": "Diesen Knowledge Pod jetzt einlesen",
  "localKnowledge.detail.actions.delete.aria": "Knowledge Pod {name} löschen",
  "localKnowledge.detail.actions.reembed.title": "Vektoren für das aktuelle Modell neu erstellen",
  "localKnowledge.detail.actions.reembed.description":
    "Erstellt alle Vektoren für das aktuelle Embedding-Modell neu. Nutze diese Aktion, nachdem das konfigurierte Embedding-Modell oder Gateway geändert wurde.",
  "localKnowledge.detail.actions.reembed.confirm": "Vektoren neu erstellen",
  "localKnowledge.detail.actions.reembed.button": "Vektoren für aktuelles Modell neu erstellen",
  "localKnowledge.detail.actions.reembed.aria":
    "Vektoren für aktuelles Modell neu erstellen: Knowledge Pod {name}",
  "localKnowledge.detail.actions.rebuild.title": "Vollständig neu aufbauen",
  "localKnowledge.detail.actions.rebuild.description":
    "Verarbeitet alle Quellen erneut, baut Chunks und Retrieval-Texte neu auf und erstellt Embeddings mit dem aktuellen Modell. Nutze diese Aktion nach Änderungen an Tokenizer, Analyse oder kontextuellem Retrieval.",
  "localKnowledge.detail.actions.rebuild.confirm": "Neu aufbauen",
  "localKnowledge.detail.actions.rebuild.button": "Vollständig neu aufbauen",
  "localKnowledge.detail.actions.rebuild.aria": "Knowledge Pod {name} vollständig neu aufbauen",
  "localKnowledge.detail.actions.refresh.title": "Geänderte Dateien aktualisieren",
  "localKnowledge.detail.actions.refresh.description":
    "Führt eine inkrementelle Aktualisierung aus. Unveränderte Dateien bleiben bestehen, geänderte Dateien werden neu eingelesen und entfernte Dateien bereinigt.",
  "localKnowledge.detail.actions.refresh.confirm": "Aktualisieren",
  "localKnowledge.detail.actions.refresh.aria":
    "Geänderte Dateien für Knowledge Pod {name} aktualisieren",
  "localKnowledge.detail.actions.repair.title": "Fehlgeschlagene Dateien reparieren",
  "localKnowledge.detail.actions.repair.description":
    "Versucht zuvor fehlgeschlagene Dateien erneut und nimmt neu geänderte Dateien im selben inkrementellen Lauf mit.",
  "localKnowledge.detail.actions.repair.confirm": "Reparieren",
  "localKnowledge.detail.actions.repair.button": "Fehlgeschlagene Dateien reparieren",
  "localKnowledge.detail.actions.repair.aria":
    "Fehlgeschlagene Dateien reparieren: Knowledge Pod {name}",
  "localKnowledge.detail.deleteAffectedSets.title": "Mitgliedschaft in Knowledge Pod Sets geändert",
  "localKnowledge.detail.deleteAffectedSets.description.one":
    "Dieser Knowledge Pod wurde aus einem Knowledge Pod Set entfernt, zu dem er gehörte.",
  "localKnowledge.detail.deleteAffectedSets.description.many":
    "Dieser Knowledge Pod wurde aus {count} Knowledge Pod Sets entfernt, zu denen er gehörte.",
  "localKnowledge.detail.index.title": "Indexstatus",
  "localKnowledge.detail.index.noJobRecorded": "Kein Job aufgezeichnet",
  "localKnowledge.detail.index.notice.complete": "Der Index ist vollständig",
  "localKnowledge.detail.index.notice.incomplete": "Der Index ist unvollständig",
  "localKnowledge.detail.compatibility.notice.ready": "Das Suchmodell ist bereit",
  "localKnowledge.detail.context.attention": "Das kontextuelle Retrieval braucht Aufmerksamkeit",
  "localKnowledge.detail.context.savedTitle": "Gespeichert",
  "localKnowledge.detail.large.partialCoverage.title": "Teilweise erfasst",
  "localKnowledge.detail.index.eta": "ETA {duration}",
  "localKnowledge.detail.index.updating": "Aktualisiert alle 2 s",
  "localKnowledge.detail.index.latestRun": "Letzter Lauf",
  "localKnowledge.detail.index.indexedDocuments": "Eingelesene Dokumente",
  "localKnowledge.detail.index.failedSkipped": "{failed} fehlgeschlagen, {skipped} übersprungen",
  "localKnowledge.detail.index.notProcessedSkipped":
    "{count} nicht eingelesen, {skipped} übersprungen",
  "localKnowledge.detail.index.noIndexedChunks": "Noch keine Chunks eingelesen",
  "localKnowledge.detail.index.chunksMissingVectors": "{count} Chunks ohne Vektoren",
  "localKnowledge.detail.index.chunksMissingVectors.one": "1 Chunk ohne Vektoren",
  "localKnowledge.detail.index.allChunksEmbedded": "Alle Chunks haben Embeddings",
  "localKnowledge.detail.index.notIndexed": "Nicht eingelesen",
  "localKnowledge.detail.index.discoveryProgress": "Discovery-Fortschritt",
  "localKnowledge.detail.index.retrievalCoverage": "Eingelesene Chunks mit Embeddings",
  "localKnowledge.detail.index.failedDocuments.one":
    "1 Dokument konnte nicht eingelesen werden. Erfolgreich eingelesene Dokumente bleiben verfügbar. Wiederhole den Versuch mit „Fehlgeschlagene Dateien reparieren“ unter „Technische Details › Wartung“.",
  "localKnowledge.detail.index.failedDocuments.many":
    "{count} Dokumente konnten nicht eingelesen werden. Erfolgreich eingelesene Dokumente bleiben verfügbar. Wiederhole den Versuch mit „Fehlgeschlagene Dateien reparieren“ unter „Technische Details › Wartung“.",
  "localKnowledge.detail.index.embeddingStopped":
    "Embedding wurde vorzeitig beendet: {message} Für {count} Chunks fehlen noch Vektoren.",
  "localKnowledge.detail.index.embeddingStopped.one":
    "Embedding wurde vorzeitig beendet: {message} Für 1 Chunk fehlen noch Vektoren.",
  "localKnowledge.detail.index.missingVectors":
    "Für {count} Chunks fehlen noch Vektoren für die semantische Suche.",
  "localKnowledge.detail.index.missingVectors.one":
    "Für 1 Chunk fehlen noch Vektoren für die semantische Suche.",
  "localKnowledge.detail.index.unsupportedDocuments.one":
    "Speichere 1 Dokument in einem unterstützten Format, damit Keiko es lesen kann.",
  "localKnowledge.detail.index.unsupportedDocuments":
    "Speichere {count} Dokumente in einem unterstützten Format, damit Keiko sie lesen kann.",
  "localKnowledge.detail.index.aligned":
    "Index und Vektoren passen für die eingelesenen Dokumente zusammen.",
  "localKnowledge.detail.compatibility.title": "Embedding-Kompatibilität",
  "localKnowledge.detail.compatibility.compatible": "Kompatibel",
  "localKnowledge.detail.compatibility.unknown": "Unbekannt",
  "localKnowledge.detail.compatibility.incompatible": "Inkompatibel",
  "localKnowledge.detail.compatibility.notConfigured": "Nicht konfiguriert",
  "localKnowledge.detail.compatibility.noProvider": "Kein Embedding-Anbieter",
  "localKnowledge.detail.compatibility.readyMessage":
    "Das fixierte Embedding-Modell ist für Embeddings konfiguriert.",
  "localKnowledge.detail.compatibility.fixGatewayMessage":
    "Embedding-Kompatibilität konnte nicht bestätigt werden. Führe nach der Gateway-Korrektur eine vollständige Neuerstellung der Vektoren aus.",
  "localKnowledge.detail.compatibility.pinnedModel": "Fixiertes Modell",
  "localKnowledge.detail.compatibility.currentModel": "Aktuelles Embedding-Modell",
  "localKnowledge.detail.compatibility.metric": "Kompatibilität",
  "localKnowledge.detail.overview.title": "Überblick",
  "localKnowledge.detail.overview.name": "Name",
  "localKnowledge.detail.overview.description": "Beschreibung",
  "localKnowledge.detail.overview.tags": "Knowledge Pod Tags",
  "localKnowledge.detail.overview.statusAria": "Status: {status}",
  "localKnowledge.detail.overview.embeddingModel": "Embedding-Modell",
  "localKnowledge.detail.overview.storageSize": "Speichergröße",
  "localKnowledge.detail.overview.unsupportedDocuments": "Nicht unterstützte Dokumente",
  "localKnowledge.detail.overview.lastIndexed": "Zuletzt eingelesen",
  "localKnowledge.detail.overview.vectorCompatible": "Vektorkompatibel",
  "localKnowledge.detail.overview.vectorUnknown": "Unbekannt — Gateway-Konfiguration prüfen",
  "localKnowledge.detail.overview.vectorIncompatible":
    "Inkompatibel — Vektoren vollständig neu erstellen",
  "localKnowledge.detail.overview.staleReasons": "Gründe für veralteten Zustand",
  "localKnowledge.detail.overview.nextSteps": "Nächste Schritte",
  "localKnowledge.detail.overview.unsupportedGuidance":
    "Hinweise zu nicht unterstützten Dokumenten",
  "localKnowledge.detail.overview.unsupported.pdfNeedsOcr":
    "Gescannte PDFs benötigen einen OCR-fähigen Extraktionspfad. Konfiguriere einen verifizierten OCR- oder Vision-Adapter oder stelle ein PDF mit Textebene bereit.",
  "localKnowledge.detail.overview.unsupported.imageNeedsOcr":
    "Reine Bilddokumente benötigen einen OCR-fähigen Extraktionspfad, bevor sie eingelesen werden können.",
  "localKnowledge.detail.overview.unsupported.ocrFailed":
    "Die OCR-Extraktion ist für mindestens ein Dokument fehlgeschlagen. Prüfe die Konfiguration des OCR-Adapters und starte das Einlesen erneut.",
  "localKnowledge.detail.overview.unsupported.unsupportedFormat":
    "Einige Dokumente werden in diesem Build nicht unterstützt. Prüfe die Diagnosen im Zustandsbericht für die betroffenen Formate und die nächsten Schritte.",
  "localKnowledge.detail.context.title": "Kontextuelles Retrieval",
  "localKnowledge.detail.context.connector":
    "Der Sync übernimmt Dokumente aus der Verbindung. Er kann keinen zusätzlichen Suchkontext erzeugen. Bei Ordner-Pods kannst du diese Funktion aktivieren.",
  "localKnowledge.detail.context.description":
    "Erzeugt beim Einlesen pro Chunk einen zusätzlichen Chat-Aufruf für Kontext. Baue den Knowledge Pod nach dem Speichern vollständig neu auf.",
  "localKnowledge.detail.context.status.ready": "Bereit",
  "localKnowledge.detail.context.status.rebuild": "Neuaufbau erforderlich",
  "localKnowledge.detail.context.status.degraded": "Eingeschränkt",
  "localKnowledge.detail.context.status.unavailable": "Nicht verfügbar",
  "localKnowledge.detail.context.status.disabled": "Deaktiviert",
  "localKnowledge.detail.context.saved":
    "Baue diesen Knowledge Pod vollständig neu auf, damit die Retrieval-Texte aktualisiert werden.",
  "localKnowledge.detail.context.saveFailed":
    "Kontextuelles Retrieval konnte nicht gespeichert werden.",
  "localKnowledge.detail.context.retrievalContext": "Retrieval-Kontext",
  "localKnowledge.detail.context.settingsSource": "Einstellungen: {source}",
  "localKnowledge.detail.context.model": "Kontextmodell",
  "localKnowledge.detail.context.gatewayDefault": "Gateway-Standard",
  "localKnowledge.detail.context.strict": "strikt",
  "localKnowledge.detail.context.nonStrict": "Fallback erlaubt",
  "localKnowledge.detail.context.staleChunks": "Veraltete Kontext-Chunks",
  "localKnowledge.detail.context.degradedChunks": "{count} eingeschränkt",
  "localKnowledge.detail.context.generateAtIndex": "Retrieval-Kontext beim Einlesen erzeugen",
  "localKnowledge.detail.context.modelId": "Kontextmodell-ID",
  "localKnowledge.detail.context.defaultModelPlaceholder":
    "Standard-Chatmodell des Gateways nutzen",
  "localKnowledge.detail.context.failOnError":
    "Einlesen fehlschlagen lassen, wenn Kontext nicht erzeugt werden kann",
  "localKnowledge.detail.context.generatedLimit": "Zeichenlimit für erzeugten Kontext",
  "localKnowledge.detail.context.documentLimit": "Zeichenlimit für Dokumentkontext",
  "localKnowledge.detail.context.save": "Retrieval-Einstellungen speichern",
  "localKnowledge.detail.sources.list": "Quellen des Knowledge Pod",
  "localKnowledge.detail.sources.selectedFiles.one": "{root} (1 ausgewählte Datei)",
  "localKnowledge.detail.sources.selectedFiles.many": "{root} ({count} ausgewählte Dateien)",
  "localKnowledge.detail.counts.failed": "{count} fehlgeschlagen",
  "localKnowledge.detail.counts.notProcessed": "{count} nicht eingelesen",
  "localKnowledge.detail.counts.skipped": "{count} übersprungen",
  "localKnowledge.detail.counts.processed": "{count} verarbeitet",
  "localKnowledge.detail.privacy.title": "Datenschutz und Löschung",
  "localKnowledge.detail.privacy.details": "Details zu Datenschutz und Löschung",
  "localKnowledge.detail.privacy.localState":
    "Eingelesener Text, Vektoren, Diagnosen und Job-Historie bleiben im lokalen Keiko-Laufzeitstatus auf diesem Gerät.",
  "localKnowledge.detail.privacy.modelGateway":
    "Ausgewählte Chunks können beim Einlesen für Embeddings und bei geerdeten Antworten über das konfigurierte Model Gateway gesendet werden, wenn du Fragen zu diesem Knowledge Pod stellst.",
  "localKnowledge.detail.privacy.deletion":
    "Beim Löschen eines Knowledge Pod werden seine lokalen Indexdaten und Mitgliedschaften in Knowledge Pod Sets entfernt. Quelldateien auf der Festplatte werden nicht gelöscht.",
  "localKnowledge.detail.diagnostics.title": "Health-Diagnosen",
  "localKnowledge.detail.diagnostics.empty":
    "Keine Parser-Diagnosen — alle Dokumente wurden sauber verarbeitet.",
  "localKnowledge.detail.diagnostics.groupedList": "Gruppierte Parser-Diagnosen",
  "localKnowledge.detail.diagnostics.list": "Parser-Diagnosen",
  "localKnowledge.detail.diagnostics.severity.info": "Info",
  "localKnowledge.detail.diagnostics.severity.warning": "Warnung",
  "localKnowledge.detail.diagnostics.severity.error": "Fehler",
  "localKnowledge.detail.diagnostics.groupAria": "{severity}: {code} ({count}x)",
  "localKnowledge.detail.diagnostics.rowAria": "{severity}: {code}",
  "localKnowledge.detail.jobs.title": "Einlese-Verlauf",
  "localKnowledge.detail.jobs.empty": "Noch keine Einlese-Jobs aufgezeichnet.",
  "localKnowledge.detail.jobs.list": "Einlese-Verlauf",
  "localKnowledge.detail.jobs.inProgress": "Läuft",
  "localKnowledge.detail.jobs.rowAria": "Job {id}: {status}",
  "localKnowledge.detail.jobs.status.queued": "In Warteschlange",
  "localKnowledge.detail.jobs.status.running": "Läuft",
  "localKnowledge.detail.jobs.status.succeeded": "Erfolgreich",
  "localKnowledge.detail.jobs.status.completedWithErrors": "Mit Dateifehlern abgeschlossen",
  "localKnowledge.detail.jobs.status.completedNotProcessed":
    "Abgeschlossen, einige Dokumente nicht eingelesen",
  "localKnowledge.detail.jobs.status.modelChanged": "Gestoppt: Suchmodell geändert",
  "localKnowledge.detail.jobs.status.modelChanging": "Gestoppt: Suchmodell wurde gewechselt",
  "localKnowledge.detail.jobs.status.failed": "Fehlgeschlagen",
  "localKnowledge.detail.jobs.status.cancelled": "Abgebrochen",
  "localKnowledge.detail.large.title": "Große Dokumente",
  "localKnowledge.detail.large.list": "Fortschritt großer Dokumente",
  "localKnowledge.detail.large.qualityWarnings": "Warnungen zur Retrieval-Qualität",
  "localKnowledge.detail.large.inProgress": "In Bearbeitung: {phases}",
  "localKnowledge.detail.large.idle": "Inaktiv",
  "localKnowledge.detail.large.coverage": "{coverage}-Abdeckung",
  "localKnowledge.detail.large.coverage.textOnly": "Gesamter Text erfasst",
  "localKnowledge.detail.large.pages": "{count} Seiten",
  "localKnowledge.detail.large.pages.one": "1 Seite",
  "localKnowledge.detail.large.chunksEmbedded": "{embedded}/{chunks} Chunks mit Embedding",
  "localKnowledge.detail.large.chunksEmbedded.one": "{embedded}/1 Chunk mit Embedding",
  "localKnowledge.detail.large.resumable": "fortsetzbar",
  "localKnowledge.detail.large.resumeFailed": "Fortsetzen fehlgeschlagen.",
  "localKnowledge.detail.large.partialCoverage.one":
    "1 Dokument wurde mit teilweiser Abdeckung eingelesen. Die Pipeline ist stabil; die Retrieval-Qualität ist für dieses Dokument eingeschränkt.",
  "localKnowledge.detail.large.partialCoverage.many":
    "{count} Dokumente wurden mit teilweiser Abdeckung eingelesen. Die Pipeline ist stabil; die Retrieval-Qualität ist für diese Dokumente eingeschränkt.",
  "localKnowledge.detail.large.resumeAria": "Unterbrochenes Einlesen großer Dokumente fortsetzen",
  "localKnowledge.detail.large.resuming": "Setze fort…",
  "localKnowledge.detail.large.resume.one": "1 Dokument fortsetzen",
  "localKnowledge.detail.large.resume.many": "{count} Dokumente fortsetzen",
  "localKnowledge.detail.recovery.title": "Einlesen unterbrochen",
  "localKnowledge.detail.recovery.resumable":
    "Keiko wurde beendet, bevor alles eingelesen war. Wähle „Einlesen fortsetzen“, um an dieser Stelle weiterzumachen.",
  "localKnowledge.detail.recovery.resuming": "Wird fortgesetzt…",
  "localKnowledge.detail.recovery.resumeAria": "Einlesen fortsetzen",
  "localKnowledge.detail.recovery.failed": "Fortsetzen fehlgeschlagen.",
  "localKnowledge.detail.large.phase.preflight": "Vorprüfung",
  "localKnowledge.detail.large.phase.extracting": "Extraktion",
  "localKnowledge.detail.large.phase.extracted": "Extrahiert",
  "localKnowledge.detail.large.phase.chunking": "Chunking",
  "localKnowledge.detail.large.phase.chunked": "In Chunks zerlegt",
  "localKnowledge.detail.large.phase.embedding": "Embedding",
  "localKnowledge.detail.large.phase.embedded": "Embedding erstellt",
  "localKnowledge.detail.large.phase.complete": "Abgeschlossen",
  "localKnowledge.detail.large.phase.cancelled": "Abgebrochen",
  "localKnowledge.detail.large.phase.failed": "Fehlgeschlagen",
  "localKnowledge.migration.title": "Wechsel des Suchmodells",
  "localKnowledge.migration.earlierModel":
    "Pods, die bei einem früheren Suchmodell geblieben sind, können während dieses Wechsels keine Fragen beantworten.",
  "localKnowledge.migration.needed":
    "Das Suchmodell wurde von {from} auf {to} geändert. Pods, die noch {from} verwenden, müssen mit {to} neu eingelesen werden. Bis der Wechsel abgeschlossen ist, antworten Pods, die mit {from} eingelesen wurden, weiter mit diesem Modell.",
  "localKnowledge.migration.neededUnconfigured":
    "Pods, die noch {from} verwenden, können nicht antworten. Dieses Modell ist nicht mehr konfiguriert. Damit sie wieder antworten können, müssen sie mit {to} neu eingelesen werden.",
  "localKnowledge.migration.failedSummary":
    "Bei {failed} von {total} Knowledge Pods ist das Einlesen mit {to} fehlgeschlagen. Der Wechsel ist abgeschlossen, sobald jeder Pod fertig, gelöscht oder unverändert gelassen ist. Bis dahin antworten Pods, die mit {from} eingelesen wurden, weiter mit diesem Modell.",
  "localKnowledge.migration.failedSummary.one":
    "Bei deinem Knowledge Pod ist das Einlesen mit {to} fehlgeschlagen. Der Wechsel ist abgeschlossen, sobald der Pod fertig, gelöscht oder unverändert gelassen ist. Bis dahin antworten Pods, die mit {from} eingelesen wurden, weiter mit diesem Modell.",
  "localKnowledge.migration.failedSummaryUnconfigured":
    "Bei {failed} von {total} Knowledge Pods ist das Einlesen mit {to} fehlgeschlagen. Der Wechsel ist abgeschlossen, sobald jeder Pod fertig, gelöscht oder unverändert gelassen ist.",
  "localKnowledge.migration.failedSummaryUnconfigured.one":
    "Bei deinem Knowledge Pod ist das Einlesen mit {to} fehlgeschlagen. Der Wechsel ist abgeschlossen, sobald der Pod fertig, gelöscht oder unverändert gelassen ist.",
  "localKnowledge.migration.repair":
    "Diese Knowledge Pods wurden mit einem anderen Suchmodell eingelesen. Sie antworten wieder, sobald sie mit {to} neu eingelesen sind: {names}.",
  "localKnowledge.migration.repairNoTarget":
    "Diese Knowledge Pods wurden mit einem anderen Suchmodell eingelesen. Sie müssen neu eingelesen werden, bevor sie wieder antworten: {names}.",
  "localKnowledge.migration.unknown.outdated":
    "Die Anzeige unten ist möglicherweise nicht mehr aktuell. Prüfe erneut, um den aktuellen Stand zu sehen.",
  "localKnowledge.migration.choose": "Für jeden Pod entscheiden",
  "localKnowledge.migration.retry": "Erneut versuchen",
  "localKnowledge.migration.repairAction": "Diese Pods neu einlesen",
  "localKnowledge.migration.running":
    "Die Knowledge Pods werden mit {to} neu eingelesen. Bis jeder gewählte Pod fertig ist, antworten Pods, die mit {from} eingelesen wurden, weiter mit diesem Modell. Danach antworten fertige Pods mit {to}. Unverändert gelassene Pods mit einem anderen Modell müssen neu eingelesen werden, bevor sie wieder antworten.",
  "localKnowledge.migration.runningUnconfigured":
    "Die Knowledge Pods werden mit {to} neu eingelesen. Fertige Pods antworten wieder, sobald jeder gewählte Pod fertig ist. Unverändert gelassene Pods mit einem anderen Modell müssen neu eingelesen werden, bevor sie wieder antworten.",
  "localKnowledge.migration.runningRepair":
    "Die Knowledge Pods werden mit {to} neu eingelesen. Diese Pods antworten wieder, sobald alle fertig sind. Alle anderen Pods antworten weiter.",
  "localKnowledge.migration.stop": "Einlesen anhalten",
  "localKnowledge.migration.stopping": "Wird angehalten…",
  "localKnowledge.migration.stopNote":
    "Beim Anhalten behält jeder verbleibende Pod sein bisheriges Modell, und das bei diesem Wechsel mit {to} Eingelesene wird verworfen. Gelöschte Pods kommen durch das Anhalten nicht zurück.",
  "localKnowledge.migration.stopFailed":
    "Das Einlesen konnte nicht angehalten werden. Versuche es erneut.",
  "localKnowledge.migration.confirm.title": "Suchmodell wechseln?",
  "localKnowledge.migration.confirm.body":
    "Pods, die mit {from} eingelesen wurden, antworten bis zum Abschluss weiter mit diesem Modell. Danach antworten fertige Pods mit {to}. Unverändert gelassene Pods mit einem anderen Modell müssen neu eingelesen werden, bevor sie wieder antworten.",
  "localKnowledge.migration.confirm.bodyUnconfigured":
    "Deine Knowledge Pods wurden mit {from} eingelesen. Dieses Modell ist nicht mehr konfiguriert. Fertige Pods antworten mit {to}, sobald der Wechsel abgeschlossen ist. Unverändert gelassene Pods mit einem anderen Modell müssen neu eingelesen werden, bevor sie wieder antworten.",
  "localKnowledge.migration.confirm.onePod": "1 Knowledge Pod",
  "localKnowledge.migration.choose.title": "Was soll mit jedem Knowledge Pod geschehen?",
  "localKnowledge.migration.choose.mixed":
    "Für die Pods hast du unterschiedliche Optionen gewählt.",
  "localKnowledge.migration.choose.all": "Für alle Pods",
  "localKnowledge.migration.choose.pod": "{name} · {documentCount} Dokumente",
  "localKnowledge.migration.choose.pod.one": "{name} · 1 Dokument",
  "localKnowledge.migration.choose.podCurrent":
    "{name} · {documentCount} Dokumente · bereits mit {to} eingelesen",
  "localKnowledge.migration.choose.podCurrent.one":
    "{name} · 1 Dokument · bereits mit {to} eingelesen",
  "localKnowledge.migration.noTarget":
    "Es ist kein Suchmodell konfiguriert. Wähle eines unter Einstellungen › Modelle, um Pods einzulesen.",
  "localKnowledge.migration.unknown.title": "Keiko konnte das Suchmodell nicht prüfen",
  "localKnowledge.migration.unknown.body":
    "Prüfe erneut, ob einer davon neu eingelesen werden muss.",
  "localKnowledge.migration.unknown.retry": "Erneut prüfen",
  "localKnowledge.migration.state.waiting":
    "Wartet: Dokumente dieses Pods werden gerade eingelesen",
  "localKnowledge.migration.choose.missing":
    "Wähle für jeden Pod eine Option, um fortzufahren. Noch offen: {count}.",
  "localKnowledge.migration.choice.reindex": "Neu einlesen",
  "localKnowledge.migration.choice.delete": "Löschen",
  "localKnowledge.migration.choice.leave": "Unverändert lassen",
  "localKnowledge.migration.choose.deleteWarning":
    "Zu löschende Pods: {names} ({documentCount} Dokumente). Sie werden sofort beim Start gelöscht, und Anhalten bringt sie nicht zurück.",
  "localKnowledge.migration.choose.deleteAck":
    "Diese Pods und die von Keiko für die Suche vorbereiteten Daten endgültig löschen",
  "localKnowledge.migration.choose.start": "Einlesen starten",
  "localKnowledge.migration.choose.startDelete": "Starten und Pods löschen ({count})",
  "localKnowledge.migration.choose.starting": "Wird gestartet…",
  "localKnowledge.migration.back": "Zurück",
  "localKnowledge.migration.repairFailed":
    "Bei {failed} dieser Knowledge Pods ist das Einlesen mit {to} fehlgeschlagen. Sie antworten wieder, sobald sie erfolgreich eingelesen wurden.",
  "localKnowledge.migration.stopNoteUnconfigured":
    "Beim Anhalten wird das bei diesem Wechsel mit {to} Eingelesene verworfen. Pods, die noch {from} verwenden, müssen neu eingelesen werden, bevor sie wieder antworten. Gelöschte Pods kommen durch das Anhalten nicht zurück.",
  "localKnowledge.migration.choose.needsAck": "Bestätige das Löschen, um fortzufahren.",
  "localKnowledge.migration.starting": "{to} wird geprüft, bevor das Einlesen beginnt.",
  "localKnowledge.migration.unfinished":
    "Ein Wechsel zu {to} wurde nicht abgeschlossen. Deine Knowledge Pods antworten wie bisher.",
  "localKnowledge.migration.discard": "Wechsel verwerfen",
  "localKnowledge.migration.discarding": "Wird verworfen…",
  "localKnowledge.migration.discardFailed":
    "Der Wechsel konnte nicht verworfen werden. Versuch es erneut.",
  "localKnowledge.migration.discardNote":
    "Verwerfen entfernt, was bei diesem Wechsel mit {to} schon eingelesen wurde.",
  "localKnowledge.migration.reason.settingsChanged":
    "die Einstellungen zum Suchmodell haben sich während des Einlesens geändert. Wähle erneut, um fortzufahren",
  "localKnowledge.migration.choose.localOnly":
    "Seine Einstellungen halten den Inhalt auf diesem Computer, deshalb kann er nicht mit diesem Suchmodell eingelesen werden.",
  "localKnowledge.migration.targetChanged":
    "Die Einstellungen zum Suchmodell haben sich geändert. Prüfe den Wechsel erneut.",
  "localKnowledge.migration.choose.listChanged":
    "Die Liste der Knowledge Pods hat sich geändert. Prüfe deine Auswahl.",
  "localKnowledge.migration.choose.deleteWarning.one":
    "Zu löschende Pods: {names} (1 Dokument). Sie werden gelöscht, sobald du startest, und Anhalten bringt sie nicht zurück.",
  "localKnowledge.migration.refused.running": "Ein Wechsel des Suchmodells läuft bereits.",
  "localKnowledge.migration.refused.noModel":
    "Es ist kein Suchmodell eingerichtet. Wähle eines unter Einstellungen › Modelle.",
  "localKnowledge.migration.refused.notNeeded":
    "Das eingestellte Suchmodell ist schon in Gebrauch. Es muss nichts gewechselt werden.",
  "localKnowledge.migration.refused.choices":
    "Die Auswahl passt nicht mehr zu den Pods. Prüfe sie und starte erneut.",
  "localKnowledge.migration.refused.missingPod":
    "Einen ausgewählten Knowledge Pod gibt es nicht mehr. Prüfe deine Auswahl und starte erneut.",
  "localKnowledge.migration.refused.upToDatePod":
    "Ein ausgewählter Knowledge Pod braucht diese Reparatur nicht mehr. Prüfe deine Auswahl und starte erneut.",
  "localKnowledge.migration.refused.cancelled":
    "Der Wechsel wurde angehalten, bevor er begonnen hat.",
  "localKnowledge.migration.refused.targetChanged":
    "Das Suchmodell hat sich seit deiner Auswahl geändert. Prüfe den Wechsel erneut.",
  "localKnowledge.migration.interrupted":
    "Das Einlesen mit {to} wurde nicht abgeschlossen. Versuche es erneut: Keiko prüft zuerst das Modell und behält das bereits Eingelesene, wenn es noch passt.",
  "localKnowledge.migration.state.unfinished": "Nicht abgeschlossen: {reason}",
  "localKnowledge.migration.interruptedStartOver":
    "Das Einlesen mit {to} wurde nicht abgeschlossen. Die Einstellungen zum Suchmodell haben sich seitdem geändert, deshalb beginnt das Einlesen von vorn.",
  "localKnowledge.migration.unfinishedUnconfigured":
    "Ein Wechsel zu {to} wurde nicht abgeschlossen.",
  "localKnowledge.migration.repairLocalOnly":
    "Die Einstellungen dieser Knowledge Pods halten ihren Inhalt auf diesem Computer, deshalb kann kein Suchmodell sie einlesen: {names}.",
  "localKnowledge.migration.reason.unexpected":
    "das Einlesen wurde durch einen Fehler in Keiko beendet. Versuche es erneut",
  "localKnowledge.migration.refused.preflight":
    "Das Suchmodell konnte nicht geprüft werden, deshalb wurde nichts geändert. Prüfe die Modellverbindung und starte erneut.",
  "localKnowledge.migration.notDeleted":
    "Diese Pods konnten nicht gelöscht werden und bleiben unverändert: {names}.",
  "localKnowledge.migration.discarded": "Der Wechsel wurde verworfen.",
  "localKnowledge.migration.noticeClose": "Hinweis schließen",
  "localKnowledge.migration.alreadyEnded": "Dieser Wechsel war bereits beendet.",
  "localKnowledge.migration.choose.apply": "Auswahl übernehmen",
  "localKnowledge.migration.progress": "Fortschritt",
  "localKnowledge.migration.summary.single": "Einlesen: {done} von 1 Pod fertig.",
  "localKnowledge.migration.summary.running": "Einlesen: {done} von {total} Pods fertig.",
  "localKnowledge.migration.summary.failed":
    "Knowledge Pods, die noch eingelesen werden müssen: {failed}.",
  "localKnowledge.migration.state.pending": "Wartet",
  "localKnowledge.migration.state.reindexing":
    "Wird eingelesen: {embedded} von {total} Abschnitten",
  "localKnowledge.migration.state.reindexing.one": "Wird eingelesen: {embedded} von 1 Abschnitt",
  "localKnowledge.migration.state.ready": "Fertig",
  "localKnowledge.migration.state.stopped": "Angehalten",
  "localKnowledge.migration.state.failed": "Fehlgeschlagen: {reason}",
  "localKnowledge.migration.state.notProcessed": "Nicht eingelesen: {reason}",
  "localKnowledge.migration.notProcessedSummary":
    "Mit {to} nicht eingelesene Knowledge Pods: {count}. Bei jedem steht der Grund. Die Umstellung ist abgeschlossen, sobald jeder Pod bereit, gelöscht oder unverändert belassen ist.",
  "localKnowledge.migration.state.current": "Bereits mit {to} eingelesen: antwortet weiter",
  "localKnowledge.migration.state.leftAnswering":
    "Unverändert: antwortet, bis die Änderung abgeschlossen ist, und muss dann erneut eingelesen werden",
  "localKnowledge.migration.state.left": "Unverändert: antwortet nach dem erneuten Einlesen wieder",
  "localKnowledge.migration.state.currentUnconfigured": "Bereits mit {to} eingelesen",
  "localKnowledge.migration.state.currentAfterChange":
    "Bereits mit {to} eingelesen: antwortet, sobald die Änderung abgeschlossen ist",
  "localKnowledge.migration.reason.incomplete": "einige Abschnitte konnten nicht eingelesen werden",
  "localKnowledge.migration.reason.indexMismatch":
    "der neue Index passte nicht zum gewählten Suchmodell. Keiko hat den bisherigen Index beibehalten. Versuche es erneut",
  "localKnowledge.migration.reason.changed":
    "der Pod hat sich während des Einlesens geändert. Versuche es erneut, um ihn einzubeziehen",
  "localKnowledge.migration.reason.interrupted":
    "die Änderung wurde unterbrochen, zum Beispiel durch einen Neustart",
  "localKnowledge.migration.reason.policyDenied":
    "die Einstellungen dieses Pods erlauben nicht, seinen Inhalt an ein Suchmodell zu senden",
  "localKnowledge.migration.reason.sourceRefused":
    "Keiko liest eine seiner Quellen nicht. Öffne den Pod und verbinde diese Quelle aus einem anderen Ordner",
  "localKnowledge.migration.reason.textMissing":
    "ein Teil seines gespeicherten Textes fehlt. Öffne den Pod und wähle „Vollständig neu aufbauen“ unter „Technische Details › Wartung“",
  "localKnowledge.migration.reason.textMissingUnconfigured":
    "ein Teil seines gespeicherten Textes fehlt. Versuche es erneut und lass diesen Pod unverändert. Öffne ihn danach und wähle „Vollständig neu aufbauen“ unter „Technische Details › Wartung“",
  "localKnowledge.migration.reason.other":
    "das neue Modell konnte ihn nicht verarbeiten. Versuche es erneut, und prüfe die Modellverbindung, wenn es wieder fehlschlägt",
};

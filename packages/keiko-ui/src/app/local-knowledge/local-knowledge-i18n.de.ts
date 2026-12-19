import type { LocalKnowledgeMessageCatalog } from "./local-knowledge-i18n.en";

export const DE_LOCAL_KNOWLEDGE_MESSAGES: LocalKnowledgeMessageCatalog = {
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
  "localKnowledge.pod.action.retry": "Erneut versuchen",
  "localKnowledge.pod.action.starting": "Wird gestartet…",
  "localKnowledge.pod.action.useInChat": "Im Chat verwenden",
  "localKnowledge.pod.action.named": "{action}: {name}",
  "localKnowledge.pod.action.delete": "{name} löschen",
  "localKnowledge.pod.action.more": "Weitere Aktionen für {name}",
  "localKnowledge.pod.menu.open": "Öffnen",
  "localKnowledge.pod.menu.details": "Details",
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
  "localKnowledge.pod.action.continue": "Weiterlesen",
  "localKnowledge.pod.action.show": "Ansehen",
  "localKnowledge.pod.meta.runDocument": "Dokument {current} von {total}",
  "localKnowledge.pod.meta.timeLeft": "noch etwa {duration}",
  "localKnowledge.pod.meta.pausedDone": "{done} von {total} fertig",
  "localKnowledge.pod.meta.placeKept": "Stelle gemerkt",
  "localKnowledge.pod.meta.interrupted": "Keiko wurde beendet · Stelle gemerkt",
  "localKnowledge.pod.meta.partlyRead.one":
    "{done} von {total} eingelesen · 1 Dokument nicht lesbar",
  "localKnowledge.pod.meta.partlyRead.many":
    "{done} von {total} eingelesen · {count} Dokumente nicht lesbar",
  "localKnowledge.pod.meta.partlyReadSearchModel":
    "{done} von {total} eingelesen · Das Suchmodell ist nicht erreichbar",
  "localKnowledge.pod.meta.failedSearchModel": "Gestoppt: Das Suchmodell ist nicht erreichbar",
  "localKnowledge.pod.meta.failed": "Vor dem Ende gestoppt",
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
  "localKnowledge.run.pagesOf": "{done} von {total} Seiten",
  "localKnowledge.run.passages": "{count} Abschnitte",
  "localKnowledge.run.searchable": "{done} von {total} · {percent} %",
  "localKnowledge.run.time": "Läuft seit {elapsed}",
  "localKnowledge.run.timeLeft": "Läuft seit {elapsed} · noch etwa {remaining}",
  "localKnowledge.run.done": "Fertig",
  "localKnowledge.run.now": "Jetzt",
  "localKnowledge.run.note":
    "Du kannst das Fenster schließen und weiterarbeiten. Wird Keiko beendet, machst du beim nächsten Mal an dieser Stelle weiter. Solange eingelesen wird, beantwortet dieser Pod noch keine Fragen.",
  "localKnowledge.add.button": "Dokumente hinzufügen",
  "localKnowledge.add.menu": "Hinzufügen aus",
  "localKnowledge.add.folder": "Ordner…",
  "localKnowledge.add.files": "Dateien…",
  "localKnowledge.add.adding": "Wird hinzugefügt…",
  "localKnowledge.add.broad.title.location":
    "„{folder}“ ist ein ganzer Benutzer- oder Laufwerksordner",
  "localKnowledge.add.broad.title.count": "„{folder}“ enthält sehr viele Dateien",
  "localKnowledge.add.broad.text.exact":
    "Mit allen Unterordnern sind das {count} Dateien. Soll der ganze Ordner in diesen Pod? Für einzelne Dokumente wähle lieber einen kleineren Ordner oder einzelne Dateien.",
  "localKnowledge.add.broad.text.more":
    "Mit allen Unterordnern sind das mindestens {count} Dateien. Soll der ganze Ordner in diesen Pod? Für einzelne Dokumente wähle lieber einen kleineren Ordner oder einzelne Dateien.",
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
  "localKnowledge.detail.partial.searchModel.title": "Das Suchmodell ist nicht erreichbar",
  "localKnowledge.detail.partial.searchModel.description.one":
    "1 Dokument ist noch nicht durchsuchbar. Die übrigen Dokumente antworten normal. Versuche es erneut, sobald das Suchmodell antwortet.",
  "localKnowledge.detail.partial.searchModel.description.many":
    "{count} Dokumente sind noch nicht durchsuchbar. Die übrigen Dokumente antworten normal. Versuche es erneut, sobald das Suchmodell antwortet.",
  "localKnowledge.detail.partial.description":
    "Die übrigen Dokumente antworten normal. Die Dateihinweise unter Technische Details nennen den Grund.",
  "localKnowledge.disconnect.title": "Dokumente aus dem Pod entfernen",
  "localKnowledge.disconnect.description":
    "Dokumente aus „{name}“ entfernen? Der Pod vergisst, was Keiko daraus eingelesen hat, und antwortet nicht mehr daraus. Dein Ordner und deine Dateien bleiben unverändert.",
  "localKnowledge.disconnect.confirm": "Entfernen",
  "localKnowledge.picker.loading": "Knowledge Pods werden geladen…",
  "localKnowledge.picker.loadFailed": "Knowledge Pods konnten nicht geladen werden.",
  "localKnowledge.picker.retry": "Erneut versuchen",
  "localKnowledge.picker.create": "Knowledge Pod erstellen",
  "localKnowledge.picker.label": "Knowledge-Pod-Quelle auswählen",
  "localKnowledge.picker.placeholder": "— Knowledge-Pod-Quelle wählen —",
  "localKnowledge.picker.menuTitle": "Verfügbare Knowledge-Pod-Quellen",
  "localKnowledge.picker.setOption": "{name} ({count} Pods)",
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
  "localKnowledge.set.podCountText": "{count} Knowledge Pods",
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
  "localKnowledge.guidance.label.embeddingMismatch": "Embedding-Abweichung",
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
  "localKnowledge.create.title": "Knowledge Pod erstellen",
  "localKnowledge.create.description": "Benenne diesen Knowledge Pod.",
  "localKnowledge.create.nameLabel": "Anzeigename des Knowledge Pod",
  "localKnowledge.create.validation.nameRequired":
    "Der Anzeigename des Knowledge Pod ist erforderlich.",
  "localKnowledge.create.creating": "Wird erstellt…",
  "localKnowledge.create.submit": "Knowledge Pod erstellen",
  "localKnowledge.overview.backToWorkspace": "Zurück zum Arbeitsbereich",
  "localKnowledge.overview.backToPods": "Alle Pods",
  "localKnowledge.overview.backToPods.aria": "Zurück zu allen Knowledge Pods",
  "localKnowledge.overview.sectionLabel": "Knowledge Pods",
  "localKnowledge.overview.emptyTitle": "Noch keine Knowledge Pods",
  "localKnowledge.overview.emptyBody":
    "Erstelle einen Knowledge Pod, um gesteuerte lokale Quellen einzulesen.",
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
  "localKnowledge.pod.useInChat.notReady": "Verfügbar, sobald der Pod bereit ist.",
  "localKnowledge.detail.sources.kind.folder": "Ordner",
  "localKnowledge.detail.sources.kind.files": "Dateien",
  "localKnowledge.detail.sources.kind.repository": "Code-Repository",
  "localKnowledge.error.api": "Etwas ist schiefgelaufen. Versuche es erneut. ({code})",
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
  "localKnowledge.detail.loadFailed": "Knowledge Pod konnte nicht geladen werden.",
  "localKnowledge.detail.retryLoad": "Knowledge Pod erneut laden",
  "localKnowledge.detail.routeError.title":
    "Bei dieser Knowledge-Pod-Seite ist ein Fehler aufgetreten",
  "localKnowledge.detail.routeError.body":
    "Die Seite konnte nicht dargestellt werden. Ihr Knowledge Pod und dessen Daten sind davon nicht betroffen.",
  "localKnowledge.detail.routeError.retry": "Erneut versuchen",
  "localKnowledge.detail.backToLocalKnowledge": "Zurück zu Knowledge Pods",
  "localKnowledge.detail.documentCounts": "Dokumentzählung",
  "localKnowledge.detail.rows.showMore": "{count} weitere {noun} anzeigen",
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
    "Zeigt, wie viele Dokumente Keiko lesen und in den Index aufnehmen konnte. Fehlgeschlagene Dokumente benötigen Aufmerksamkeit.",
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
    "Öffnet technische Details zu Quellen, Embeddings, Retrieval und Job-Verlauf. Nützlich, wenn Antworten erwartete Inhalte vermissen lassen.",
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
    "Vektoren von Knowledge Pod {name} für das aktuelle Embedding-Modell neu erstellen",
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
    "Fehlgeschlagene Dateien für Knowledge Pod {name} reparieren",
  "localKnowledge.detail.deleteAffectedSets.title": "Mitgliedschaft in Knowledge Pod Sets geändert",
  "localKnowledge.detail.deleteAffectedSets.description.one":
    "Dieser Knowledge Pod wurde aus einem Knowledge Pod Set entfernt, zu dem er gehörte.",
  "localKnowledge.detail.deleteAffectedSets.description.many":
    "Dieser Knowledge Pod wurde aus {count} Knowledge Pod Sets entfernt, zu denen er gehörte.",
  "localKnowledge.detail.index.title": "Indexstatus",
  "localKnowledge.detail.index.noJobRecorded": "Kein Job aufgezeichnet",
  "localKnowledge.detail.index.runFailed": "Einlesen fehlgeschlagen: {message}",
  "localKnowledge.detail.index.eta": "ETA {duration}",
  "localKnowledge.detail.index.updating": "Aktualisiert alle 2 s",
  "localKnowledge.detail.index.latestRun": "Letzter Lauf",
  "localKnowledge.detail.index.indexedDocuments": "Eingelesene Dokumente",
  "localKnowledge.detail.index.failedSkipped": "{failed} fehlgeschlagen, {skipped} übersprungen",
  "localKnowledge.detail.index.noIndexedChunks": "Noch keine Chunks eingelesen",
  "localKnowledge.detail.index.chunksMissingVectors": "{count} Chunks ohne Vektoren",
  "localKnowledge.detail.index.allChunksEmbedded": "Alle Chunks haben Embeddings",
  "localKnowledge.detail.index.notIndexed": "Nicht eingelesen",
  "localKnowledge.detail.index.discoveryProgress": "Discovery-Fortschritt",
  "localKnowledge.detail.index.retrievalCoverage": "Eingelesene Chunks mit Embeddings",
  "localKnowledge.detail.index.failedDocuments.one":
    "1 Dokument konnte nicht eingelesen werden. Erfolgreich eingelesene Dokumente bleiben verfügbar. Wiederhole den Versuch mit „Fehlgeschlagene Dateien reparieren“ unter „Technische Details › Wartung“.",
  "localKnowledge.detail.index.failedDocuments.many":
    "{count} Dokumente konnten nicht eingelesen werden. Erfolgreich eingelesene Dokumente bleiben verfügbar. Wiederhole den Versuch mit „Fehlgeschlagene Dateien reparieren“ unter „Technische Details › Wartung“.",
  "localKnowledge.detail.index.embeddingStopped":
    "Embedding wurde vorzeitig beendet: {message}. Für {count} Chunks fehlen noch Vektoren.",
  "localKnowledge.detail.index.missingVectors":
    "Für {count} Chunks fehlen noch Vektoren für die semantische Suche.",
  "localKnowledge.detail.index.unsupportedDocuments":
    "{count} Dokumente benötigen einen anderen Extraktionspfad, bevor sie eingelesen werden können.",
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
  "localKnowledge.detail.compatibility.legacyHealth": "Legacy-Health",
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
  "localKnowledge.detail.context.description":
    "Erzeugt beim Einlesen pro Chunk einen zusätzlichen Chat-Aufruf für Kontext. Baue den Knowledge Pod nach dem Speichern vollständig neu auf.",
  "localKnowledge.detail.context.status.ready": "Bereit",
  "localKnowledge.detail.context.status.rebuild": "Neuaufbau erforderlich",
  "localKnowledge.detail.context.status.degraded": "Eingeschränkt",
  "localKnowledge.detail.context.status.unavailable": "Nicht verfügbar",
  "localKnowledge.detail.context.status.disabled": "Deaktiviert",
  "localKnowledge.detail.context.saved":
    "Gespeichert. Baue diesen Knowledge Pod vollständig neu auf, damit die Retrieval-Texte aktualisiert werden.",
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
  "localKnowledge.detail.jobs.status.failed": "Fehlgeschlagen",
  "localKnowledge.detail.jobs.status.cancelled": "Abgebrochen",
  "localKnowledge.detail.large.title": "Große Dokumente",
  "localKnowledge.detail.large.list": "Fortschritt großer Dokumente",
  "localKnowledge.detail.large.qualityWarnings": "Warnungen zur Retrieval-Qualität",
  "localKnowledge.detail.large.inProgress": "In Bearbeitung: {phases}",
  "localKnowledge.detail.large.idle": "Inaktiv",
  "localKnowledge.detail.large.coverage": "{coverage}-Abdeckung",
  "localKnowledge.detail.large.pages": "{count} Seiten",
  "localKnowledge.detail.large.chunksEmbedded": "{embedded}/{chunks} Chunks mit Embedding",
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
    "Keiko wurde beendet, bevor alles eingelesen war. Die Stelle ist gemerkt: Weiterlesen macht dort weiter.",
  "localKnowledge.detail.recovery.resuming": "Wird fortgesetzt…",
  "localKnowledge.detail.recovery.resumeAria": "Unterbrochenes Einlesen fortsetzen",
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
  "localKnowledge.migration.title": "Wechsel des Embedding-Modells",
  "localKnowledge.migration.needed":
    "Das Embedding-Modell wurde von {from} auf {to} geändert. Jeder Knowledge Pod braucht einen neuen Index mit {to}. Bis der Wechsel abgeschlossen ist, antworten Pods, die mit {from} indexiert sind, weiter mit diesem Modell.",
  "localKnowledge.migration.neededUnconfigured":
    "Deine Knowledge Pods wurden mit {from} indexiert. Dieses Modell ist nicht mehr konfiguriert, deshalb können sie nicht antworten. Jeder Pod braucht einen neuen Index mit {to}.",
  "localKnowledge.migration.failedSummary":
    "Bei {failed} von {total} Knowledge Pods ist die Neu-Indexierung mit {to} fehlgeschlagen. Der Wechsel ist abgeschlossen, sobald jeder Pod fertig, gelöscht oder unverändert gelassen ist. Bis dahin antworten Pods, die mit {from} indexiert sind, weiter mit diesem Modell.",
  "localKnowledge.migration.failedSummaryUnconfigured":
    "Bei {failed} von {total} Knowledge Pods ist die Neu-Indexierung mit {to} fehlgeschlagen. Der Wechsel ist abgeschlossen, sobald jeder Pod fertig, gelöscht oder unverändert gelassen ist.",
  "localKnowledge.migration.repair":
    "Diese Knowledge Pods wurden mit einem anderen Embedding-Modell indexiert und antworten erst wieder, wenn sie mit {to} neu indexiert sind: {names}.",
  "localKnowledge.migration.choose": "Für jeden Pod entscheiden",
  "localKnowledge.migration.retry": "Erneut versuchen",
  "localKnowledge.migration.repairAction": "Diese Pods neu indexieren",
  "localKnowledge.migration.running":
    "Die Knowledge Pods werden mit {to} neu indexiert. Bis jeder gewählte Pod fertig ist, antworten Pods, die mit {from} indexiert sind, weiter mit diesem Modell. Danach antworten neu indexierte Pods mit {to}, und unverändert gelassene Pods antworten erst nach einer Neu-Indexierung wieder.",
  "localKnowledge.migration.runningUnconfigured":
    "Die Knowledge Pods werden mit {to} neu indexiert. Neu indexierte Pods antworten wieder, sobald jeder gewählte Pod fertig ist. Unverändert gelassene Pods bleiben bis zu einer Neu-Indexierung nicht verfügbar.",
  "localKnowledge.migration.runningRepair":
    "Die Knowledge Pods werden mit {to} neu indexiert. Diese Pods antworten wieder, sobald alle fertig sind. Alle anderen Pods antworten weiter.",
  "localKnowledge.migration.stop": "Neu-Indexierung anhalten",
  "localKnowledge.migration.stopping": "Wird angehalten…",
  "localKnowledge.migration.stopNote":
    "Beim Anhalten bleibt {from} für jeden Pod erhalten. Pods, die du löschen wolltest, sind bereits gelöscht.",
  "localKnowledge.migration.stopFailed":
    "Die Neu-Indexierung konnte nicht angehalten werden. Versuche es erneut.",
  "localKnowledge.migration.confirm.title": "Embedding-Modell wechseln?",
  "localKnowledge.migration.confirm.body":
    "Bis der Wechsel abgeschlossen ist, antworten Pods, die mit {from} indexiert sind, weiter mit diesem Modell. Danach antworten neu indexierte Pods mit {to}, gelöschte Pods sind entfernt, und unverändert gelassene Pods antworten erst nach einer Neu-Indexierung wieder.",
  "localKnowledge.migration.confirm.bodyUnconfigured":
    "Deine Knowledge Pods wurden mit {from} indexiert. Dieses Modell ist nicht mehr konfiguriert, deshalb können sie gerade nicht antworten. Neu indexierte Pods antworten mit {to}, sobald der Wechsel abgeschlossen ist. Unverändert gelassene Pods bleiben bis zu einer Neu-Indexierung nicht verfügbar.",
  "localKnowledge.migration.confirm.counts":
    "Betroffene Knowledge Pods: {podCount}. Dokumente: {documentCount}.",
  "localKnowledge.migration.choose.title": "Was soll mit jedem Knowledge Pod geschehen?",
  "localKnowledge.migration.choose.all": "Für alle Pods",
  "localKnowledge.migration.choose.pod": "{name} · {documentCount} Dokumente",
  "localKnowledge.migration.choose.missing":
    "Wähle für jeden Pod eine Option, um fortzufahren. Noch offen: {count}.",
  "localKnowledge.migration.choice.reindex": "Jetzt neu indexieren",
  "localKnowledge.migration.choice.delete": "Löschen",
  "localKnowledge.migration.choice.leave": "Unverändert lassen",
  "localKnowledge.migration.choose.deleteWarning":
    "Zu löschende Pods: {names}. Sie werden sofort beim Start gelöscht, und Anhalten bringt sie nicht zurück.",
  "localKnowledge.migration.choose.deleteAck":
    "Diese Pods und alles, was in ihnen indexiert ist, endgültig löschen",
  "localKnowledge.migration.choose.start": "Neu-Indexierung starten",
  "localKnowledge.migration.choose.startDelete": "Starten und Pods löschen ({count})",
  "localKnowledge.migration.choose.starting": "Wird gestartet…",
  "localKnowledge.migration.back": "Zurück",
  "localKnowledge.migration.repairFailed":
    "Bei {failed} dieser Knowledge Pods ist die Neu-Indexierung mit {to} fehlgeschlagen. Sie antworten erst wieder, wenn sie neu indexiert oder gelöscht sind.",
  "localKnowledge.migration.stopNoteUnconfigured":
    "Nach dem Anhalten bleibt jeder Pod bis zu einer Neu-Indexierung nicht verfügbar. Pods, die du löschen wolltest, sind bereits gelöscht.",
  "localKnowledge.migration.choose.needsAck": "Bestätige das Löschen, um fortzufahren.",
  "localKnowledge.migration.progress": "Fortschritt",
  "localKnowledge.migration.summary.running": "Neu-Indexierung: {done} von {total} Pods fertig.",
  "localKnowledge.migration.summary.failed": "Nicht neu indexierte Knowledge Pods: {failed}.",
  "localKnowledge.migration.state.pending": "Wartet",
  "localKnowledge.migration.state.reindexing":
    "Wird neu indexiert: {embedded} von {total} Abschnitten",
  "localKnowledge.migration.state.ready": "Fertig",
  "localKnowledge.migration.state.stopped": "Angehalten",
  "localKnowledge.migration.state.failed": "Fehlgeschlagen: {reason}",
  "localKnowledge.migration.state.current": "Bereits mit {to} indexiert: antwortet weiter",
  "localKnowledge.migration.state.left":
    "Unverändert: antwortet erst nach einer Neu-Indexierung wieder",
  "localKnowledge.migration.reason.incomplete": "nicht jeder Abschnitt konnte neu indexiert werden",
  "localKnowledge.migration.reason.changed":
    "der Pod hat sich während der Neu-Indexierung geändert. Versuche es erneut, um ihn einzubeziehen",
  "localKnowledge.migration.reason.interrupted":
    "die Änderung wurde unterbrochen, zum Beispiel durch einen Neustart. Versuche es erneut, um fortzufahren",
  "localKnowledge.migration.reason.policyDenied":
    "die Einstellungen dieses Pods erlauben nicht, seinen Inhalt an ein Embedding-Modell zu senden",
  "localKnowledge.migration.reason.other":
    "das neue Modell konnte ihn nicht verarbeiten. Versuche es erneut, und prüfe die Modellverbindung, wenn es wieder fehlschlägt",
};

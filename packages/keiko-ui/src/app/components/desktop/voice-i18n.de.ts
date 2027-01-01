import type { VOICE_EN_MESSAGES } from "./voice-i18n.en";

export const VOICE_DE_MESSAGES: Readonly<Record<keyof typeof VOICE_EN_MESSAGES, string>> = {
  "common.tryAgain": "Erneut versuchen",
  "common.dismiss": "Ausblenden",
  "chat.memory.notUsed": "Keiko nutzt das nicht.",
  "voice.error.noMicrophone":
    "Es wurde kein Mikrofon gefunden. Schließe ein Mikrofon an und versuche es erneut.",
  "voice.dictation.starting": "Mikrofon wird gestartet…",
  "voice.dictation.stop": "Diktat beenden",
  "voice.dictation.finishing": "Diktat wird abgeschlossen…",
  "voice.dictation.transcribing": "Diktat wird transkribiert…",
  "voice.dictation.start": "Nachricht diktieren",
  "voice.dictation.privacy":
    "Audio wird nur an deinen konfigurierten Speech-to-Text-Endpunkt gesendet und nicht gespeichert.",
  "voice.dictation.error.permission":
    "Der Zugriff auf das Mikrofon wurde verweigert. Erlaube den Mikrofonzugriff im Browser, um diktieren zu können.",
  "voice.dictation.error.unsupported":
    "Dieser Browser unterstützt kein Mikrofondiktat. Tippe deine Nachricht ein.",
  "voice.dictation.error.unavailable":
    "Die Spracherkennung ist nicht verfügbar. Tippe deine Nachricht ein oder versuche es später erneut.",
  "voice.dictation.error.negotiationFailed":
    "Live-Diktat konnte keine Verbindung herstellen. Versuche es erneut, um das Standarddiktat zu verwenden.",
  "voice.dictation.error.connectionFailed":
    "Die Live-Diktat-Verbindung wurde unterbrochen. Versuche es erneut, um das Standarddiktat zu verwenden.",
  "voice.dictation.error.supportId": "Support-ID: {correlationId}",
  "voice.dictation.error.transcription":
    "Die Transkription ist fehlgeschlagen. Diktiere deine Nachricht erneut oder tippe sie ein.",
  "voice.dictation.error.capture":
    "Die Aufnahme ist fehlgeschlagen. Prüfe dein Mikrofon und den Mikrofonzugriff im Browser. Versuche es erneut oder tippe deine Nachricht.",
  "voice.dictation.error.draftTooLong":
    "Deine Nachricht ist zu lang. Kürze sie und klicke dann auf das Mikrofon, um das aufbewahrte Diktat einzufügen.",
  "voice.dictation.preparingMic": "Mikrofon wird vorbereitet…",
  "voice.dictation.capturing": "Sprache wird erfasst…",
  "voice.dictation.listening": "Hört zu…",
  "voice.dictation.empty":
    "Keine Sprache erkannt. Klicke auf das Mikrofon, um es erneut zu versuchen.",
  "voice.dictation.preview": "Vorschau des Diktat-Transkripts",
  "voice.dictation.ready": "Transkript ist zur Prüfung bereit.",
  "voice.dictation.review": "Diktat prüfen",
  "voice.dictation.insertAria": "Transkript in die Nachricht einfügen",
  "voice.dictation.insert": "Einfügen",
  "voice.dictation.rerecordAria": "Diktat erneut aufnehmen",
  "voice.dictation.rerecord": "Neu aufnehmen",
  "voice.dictation.discardAria": "Diktat verwerfen",
  "voice.dictation.discard": "Verwerfen",
  "voice.realtime.starting": "Mikrofon wird gestartet…",
  "voice.realtime.connecting": "Realtime Voice wird verbunden…",
  "voice.realtime.stop": "Realtime Voice beenden",
  "voice.realtime.start": "Realtime Voice starten",
  "voice.realtime.privacy":
    "Dein Audio wird direkt an den konfigurierten Realtime-Anbieter gestreamt und nicht gespeichert.",
  "voice.realtime.error.permission":
    "Der Zugriff auf das Mikrofon wurde verweigert. Erlaube den Mikrofonzugriff im Browser, um Realtime Voice zu nutzen.",
  "voice.realtime.error.unsupported": "Dieser Browser unterstützt Realtime Voice nicht.",
  "voice.realtime.error.unavailable": "Realtime Voice ist gerade nicht verfügbar.",
  "voice.realtime.error.negotiationFailed":
    "Die Realtime-Voice-Verbindung konnte nicht aufgebaut werden.",
  "voice.realtime.error.connectionFailed": "Die Realtime-Voice-Verbindung wurde getrennt.",
  "voice.realtime.memory.one": "1 abgerufene Erinnerung aktiv.",
  "voice.realtime.memory.many": "{count} abgerufene Erinnerungen aktiv.",
  "voice.realtime.memory.contextActive": "MemoriaViva-Kontext aktiv.",
  "voice.realtime.memory.region": "MemoriaViva-Sprachspeicher",
  "voice.realtime.status": "Realtime-Voice-Status",
  "voice.realtime.connected": "Realtime Voice verbunden.",
  "voice.playback.mute": "Assistenzstimme stummschalten",
  "voice.playback.unmute": "Assistenzstimme aktivieren",
  "voice.playback.privacy":
    "Sprachausgabe ist optional. Die vollständige Antwort bleibt immer als Text in der Konversation verfügbar.",
  "voice.playback.preparing": "Sprachausgabe wird vorbereitet…",
  "voice.playback.speaking": "Die Assistenz spricht.",
  "voice.playback.paused": "Sprachausgabe pausiert.",
  "voice.playback.interrupted": "Sprachausgabe unterbrochen.",
  "voice.playback.stopped": "Sprachausgabe beendet.",
  "voice.playback.failed":
    "Die Sprachausgabe konnte nicht abgespielt werden. Die vollständige Antwort wird als Text angezeigt.",
  "voice.playback.finished": "Sprachausgabe abgeschlossen.",
  "voice.playback.pause": "Pausieren",
  "voice.playback.resume": "Fortsetzen",
  "voice.playback.stop": "Stoppen",
  "voice.playback.replay": "Erneut abspielen",
  "voice.playback.textFallback":
    "Die vollständige Antwort der Assistenz ist als Text in der Konversation verfügbar.",
};

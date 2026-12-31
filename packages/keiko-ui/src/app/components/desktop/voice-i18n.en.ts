export const VOICE_EN_MESSAGES = {
  "common.tryAgain": "Try again",
  "common.dismiss": "Dismiss",
  "chat.memory.notUsed": "Keiko does not use this.",
  "voice.error.noMicrophone": "No microphone was found. Connect a microphone and try again.",
  "voice.dictation.starting": "Starting microphone…",
  "voice.dictation.stop": "Stop dictation",
  "voice.dictation.finishing": "Finishing dictation…",
  "voice.dictation.transcribing": "Transcribing your dictation…",
  "voice.dictation.start": "Dictate a message",
  "voice.dictation.privacy":
    "Audio is sent only to your configured speech-to-text endpoint and is not stored.",
  "voice.dictation.error.permission":
    "Microphone access was denied. Allow microphone access in your browser to dictate.",
  "voice.dictation.error.unsupported":
    "This browser does not support microphone dictation. Type your message instead.",
  "voice.dictation.error.unavailable":
    "Speech recognition is unavailable. Type your message or try again later.",
  "voice.dictation.error.negotiationFailed":
    "Live dictation could not connect. Try again to use standard dictation.",
  "voice.dictation.error.connectionFailed":
    "The live dictation connection was interrupted. Try again to use standard dictation.",
  "voice.dictation.error.supportId": "Support ID: {correlationId}",
  "voice.dictation.error.transcription":
    "Transcription failed. Dictate your message again or type it.",
  "voice.dictation.error.capture":
    "Recording failed. Check your microphone and browser access, then try again or type your message.",
  "voice.dictation.error.draftTooLong":
    "Your message is too long. Shorten it, then click the microphone to insert the retained dictation.",
  "voice.dictation.preparingMic": "Preparing mic…",
  "voice.dictation.capturing": "Capturing speech…",
  "voice.dictation.listening": "Listening…",
  "voice.dictation.empty": "No speech was recognized. Click the microphone to try again.",
  "voice.dictation.preview": "Dictation transcript preview",
  "voice.dictation.ready": "Transcript ready for review.",
  "voice.dictation.review": "Review your dictation",
  "voice.dictation.insertAria": "Insert transcript into the message",
  "voice.dictation.insert": "Insert",
  "voice.dictation.rerecordAria": "Re-record the dictation",
  "voice.dictation.rerecord": "Re-record",
  "voice.dictation.discardAria": "Discard the dictation",
  "voice.dictation.discard": "Discard",
  "voice.realtime.starting": "Starting microphone…",
  "voice.realtime.connecting": "Connecting realtime voice…",
  "voice.realtime.stop": "Stop realtime voice",
  "voice.realtime.start": "Start realtime voice",
  "voice.realtime.privacy":
    "Your audio is streamed directly to your configured realtime provider and is not stored.",
  "voice.realtime.error.permission":
    "Microphone access was denied. Allow microphone access in your browser to use realtime voice.",
  "voice.realtime.error.unsupported": "This browser does not support realtime voice.",
  "voice.realtime.error.unavailable": "Realtime voice is not available right now.",
  "voice.realtime.error.negotiationFailed": "Realtime voice connection could not be established.",
  "voice.realtime.error.connectionFailed": "Realtime voice connection was lost.",
  "voice.realtime.memory.one": "1 recalled memory active.",
  "voice.realtime.memory.many": "{count} recalled memories active.",
  "voice.realtime.memory.contextActive": "MemoriaViva context active.",
  "voice.realtime.memory.region": "MemoriaViva voice memory",
  "voice.realtime.status": "Realtime voice status",
  "voice.realtime.connected": "Realtime voice connected.",
  "voice.playback.mute": "Mute assistant voice",
  "voice.playback.unmute": "Unmute assistant voice",
  "voice.playback.privacy":
    "Assistant speech is optional. The full response is always available as text in the conversation.",
  "voice.playback.preparing": "Preparing the spoken response…",
  "voice.playback.speaking": "The assistant is speaking.",
  "voice.playback.paused": "Spoken response paused.",
  "voice.playback.interrupted": "Spoken response interrupted.",
  "voice.playback.stopped": "Spoken response stopped.",
  "voice.playback.failed":
    "The spoken response could not be played. The full reply is shown as text.",
  "voice.playback.finished": "Spoken response finished.",
  "voice.playback.pause": "Pause",
  "voice.playback.resume": "Resume",
  "voice.playback.stop": "Stop",
  "voice.playback.replay": "Replay",
  "voice.playback.textFallback":
    "The assistant's full response is available as text in the conversation.",
} as const;

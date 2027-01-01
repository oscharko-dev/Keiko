# Voice, playback and presence

The avatar, microphone, waveform and conversation controls lack an equivalent silent experience.

[Usage, cautions and accessibility](../guide.html#voice) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/voice.txt)

- Dictation and waveform
- Playback and realtime dialogue
- Avatar and aura

The composer uses the dialogue switch and the interrupt button. Its connected and recovery
announcement uses VoiceDialogAnnouncement, and VoiceRealtimeStatus offers recovery on a connection
failure. Keep the active persona choice in Settings. Use a
distinct description id in each Chat, including when two interruption controls are disabled.

While the interface hides MemoriaViva, the connected voice status omits the memory region,
recalled count and earlier proposals even if a restored session supplies them.

## Attachments during spoken questions

Keep the selected files visible and removable during dialogue. Scroll the file list within the
composer so it cannot hide the controls or the notice. If more than 16 files are selected,
explain beside the files that the next spoken question will go without them. After the question
is sent, confirm the omission in a dismissible notice and keep all files selected for retry.
Restore the normal attachment label as soon as the selection returns to 16 files or fewer.

## Skill selection

Keep the dialogue switch disabled while the chat loads its skill. A person already in
voice dialogue can still leave it. Retry a held final against the original chat's loaded
selection before admitting the spoken turn.

## Migration package 2

- [KeikoAvatarScene.module.css](../../packages/keiko-ui/src/app/components/desktop/KeikoAvatarScene.module.css)
- [KeikoAvatarScene.tsx](../../packages/keiko-ui/src/app/components/desktop/KeikoAvatarScene.tsx)
- [VoiceDialogMode.tsx](../../packages/keiko-ui/src/app/components/desktop/VoiceDialogMode.tsx)
- [VoiceDictation.module.css](../../packages/keiko-ui/src/app/components/desktop/VoiceDictation.module.css)
- [VoiceDictation.tsx](../../packages/keiko-ui/src/app/components/desktop/VoiceDictation.tsx)
- [VoiceDictationWaveform.tsx](../../packages/keiko-ui/src/app/components/desktop/VoiceDictationWaveform.tsx)
- [VoicePlayback.tsx](../../packages/keiko-ui/src/app/components/desktop/VoicePlayback.tsx)
- [VoiceRealtime.tsx](../../packages/keiko-ui/src/app/components/desktop/VoiceRealtime.tsx)

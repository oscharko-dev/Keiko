# Shared composer and attachments

ComposerShell exists. The one-row footer and its narrow order (components.html#composer-narrow), code editing, file rejection, speed readings and failure recovery need one visual contract.

[Usage, cautions and accessibility](../guide.html#composer) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/composer.txt)

- ComposerShell and MarkdownComposer
- Draft, attachments and paste
- Use body-small for a notice asking for action, including a blocked send, microphone
  setup, model selection or attachment recovery. Its size follows the action independently
  of severity. Keep a passive model check or delivery receipt at caption size.
- Markdown source and formatting
- Speed, start and stop

## File intake

A file or model that cannot be used gets a warning with the next choice. A failed transfer
gets an error and a retry step. Keep the affected file name and the reason in one announcement.

## Speed while the first samples arrive

On the first streamed output lift the needle just off rest and show a short neutral arc.
When the start was observed, the details and accessible name include the time to first output. The live rate and level take over once
two subsequent counts span two seconds. Keep the last speed through a brief tool step of
the same run. Count-only history cannot start the dial.

## Migration package 2

- [AttachmentStrip.tsx](../../packages/keiko-ui/src/app/components/desktop/AttachmentStrip.tsx)
- [ChatSourceList.tsx](../../packages/keiko-ui/src/app/components/desktop/ChatSourceList.tsx)
- [ChatSentFiles.tsx](../../packages/keiko-ui/src/app/components/desktop/files/ChatSentFiles.tsx)
- [FileCard.tsx](../../packages/keiko-ui/src/app/components/desktop/files/FileCard.tsx)
- [fileCard.module.css](../../packages/keiko-ui/src/app/components/desktop/files/fileCard.module.css)
- [fileTypeIcon.module.css](../../packages/keiko-ui/src/app/components/desktop/files/fileTypeIcon.module.css)
- [fileTypeColours.module.css](../../packages/keiko-ui/src/app/components/desktop/files/fileTypeColours.module.css)
- [CodingWorkbenchSentFiles.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchSentFiles.tsx)
- [ChatDraftStatus.tsx](../../packages/keiko-ui/src/app/components/desktop/ChatDraftStatus.tsx)
- [ComposerBar.module.css](../../packages/keiko-ui/src/app/components/desktop/composer/ComposerBar.module.css)
- [ComposerBar.tsx](../../packages/keiko-ui/src/app/components/desktop/composer/ComposerBar.tsx)
- [composerBarPlan.ts](../../packages/keiko-ui/src/app/components/desktop/composer/composerBarPlan.ts)
- [ComposerShell.tsx](../../packages/keiko-ui/src/app/components/desktop/composer/ComposerShell.tsx)
- [MarkdownComposer.module.css](../../packages/keiko-ui/src/app/components/desktop/composer/MarkdownComposer.module.css)
- [MarkdownComposer.tsx](../../packages/keiko-ui/src/app/components/desktop/composer/MarkdownComposer.tsx)
- [composer-code-runtime.ts](../../packages/keiko-ui/src/app/components/desktop/composer/composer-code-runtime.ts)
- [composer-code-view.ts](../../packages/keiko-ui/src/app/components/desktop/composer/composer-code-view.ts)
- [composerFiles.ts](../../packages/keiko-ui/src/app/components/desktop/composer/composerFiles.ts)
- [composerParts.module.css](../../packages/keiko-ui/src/app/components/desktop/composer/composerParts.module.css)
- [MarkdownEditor.module.css](../../packages/keiko-ui/src/app/components/desktop/markdown-editor/MarkdownEditor.module.css)
- [MarkdownEditor.tsx](../../packages/keiko-ui/src/app/components/desktop/markdown-editor/MarkdownEditor.tsx)
- [MarkdownEditorToolbar.tsx](../../packages/keiko-ui/src/app/components/desktop/markdown-editor/MarkdownEditorToolbar.tsx)
- [ModelWait.module.css](../../packages/keiko-ui/src/app/components/desktop/model-speed/ModelWait.module.css)
- [ModelSpeedGauge.module.css](../../packages/keiko-ui/src/app/components/desktop/model-speed/ModelSpeedGauge.module.css)
- [ModelSpeedGauge.tsx](../../packages/keiko-ui/src/app/components/desktop/model-speed/ModelSpeedGauge.tsx)
- [ModelSpeedIndicator.tsx](../../packages/keiko-ui/src/app/components/desktop/model-speed/ModelSpeedIndicator.tsx)
- [ModelSpeedReadingContext.tsx](../../packages/keiko-ui/src/app/components/desktop/model-speed/ModelSpeedReadingContext.tsx)
- [ModelSpeedThresholdsContext.tsx](../../packages/keiko-ui/src/app/components/desktop/model-speed/ModelSpeedThresholdsContext.tsx)
- [modelSpeedReading.ts](../../packages/keiko-ui/src/app/components/desktop/model-speed/modelSpeedReading.ts)
- [useModelSpeed.ts](../../packages/keiko-ui/src/app/components/desktop/model-speed/useModelSpeed.ts)
- [model-speed.ts](../../packages/keiko-ui/src/lib/model-speed.ts)

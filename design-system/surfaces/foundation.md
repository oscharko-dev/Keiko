# Shared controls and notices

Globals, native resets and local picker geometry have no common target, density or severity contract.

[Usage, cautions and accessibility](../guide.html#foundation) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/foundation.txt)

- Button, icon and toggle
- KeikoSelect and stepper
- SetupHint, claim and failure notices
- Semantic wrappers and icons
- Dialog owns the portal, backdrop, native dialog and accessible title. Its caller owns
  focus placement, keyboard handling and the decision about closing a busy operation.

## Migration package 1

- [ClaimNoticeLine.module.css](../../packages/keiko-ui/src/app/components/desktop/ClaimNoticeLine.module.css)
- [ClaimNoticeLine.tsx](../../packages/keiko-ui/src/app/components/desktop/ClaimNoticeLine.tsx)
- [DiagnosticReadinessNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/DiagnosticReadinessNotice.tsx)
- [ErrorNotice.module.css](../../packages/keiko-ui/src/app/components/desktop/ErrorNotice.module.css)
- [ErrorNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/ErrorNotice.tsx)
- [BrowserSessionWait.tsx](../../packages/keiko-ui/src/app/components/desktop/BrowserSessionWait.tsx)
- [JiraPodWait.tsx](../../packages/keiko-ui/src/app/components/desktop/JiraPodWait.tsx)
- [Banner.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/Banner.module.css)
- [Banner.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/Banner.tsx)
- [Ico.tsx](../../packages/keiko-ui/src/app/components/desktop/Ico.tsx)
- [Ico.module.css](../../packages/keiko-ui/src/app/components/desktop/Ico.module.css)
- [Icons.tsx](../../packages/keiko-ui/src/app/components/desktop/Icons.tsx)
- [ShellIcons.tsx](../../packages/keiko-ui/src/app/components/desktop/ShellIcons.tsx)
- [KeikoSelect.module.css](../../packages/keiko-ui/src/app/components/desktop/KeikoSelect.module.css)
- [KeikoSelect.tsx](../../packages/keiko-ui/src/app/components/desktop/KeikoSelect.tsx)
- [NumberControlStepper.tsx](../../packages/keiko-ui/src/app/components/desktop/NumberControlStepper.tsx)
- [SetupHint.module.css](../../packages/keiko-ui/src/app/components/desktop/SetupHint.module.css)
- [SetupHint.tsx](../../packages/keiko-ui/src/app/components/desktop/SetupHint.tsx)
- [WindowTypeLimitNotice.module.css](../../packages/keiko-ui/src/app/components/desktop/WindowTypeLimitNotice.module.css)
- [WindowTypeLimitNoticeView.tsx](../../packages/keiko-ui/src/app/components/desktop/WindowTypeLimitNoticeView.tsx)
- [AnnouncerContext.tsx](../../packages/keiko-ui/src/app/components/desktop/context/AnnouncerContext.tsx)
- [native-element-styles.ts](../../packages/keiko-ui/src/app/components/desktop/native-element-styles.ts)
- [ActionsMenu.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/ActionsMenu.module.css)
- [ActionsMenu.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/ActionsMenu.tsx)
- [Button.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/Button.module.css)
- [Button.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/Button.tsx)
- [DisclosureSummary.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/DisclosureSummary.module.css)
- [DisclosureSummary.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/DisclosureSummary.tsx)
- [Dialog.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/Dialog.tsx)
- [InlineMessage.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/InlineMessage.module.css)
- [InlineMessage.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/InlineMessage.tsx)
- [PaneResizer.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/PaneResizer.tsx)
- [PaneResizer.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/PaneResizer.module.css)
- [SelectField.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/SelectField.module.css)
- [SelectField.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/SelectField.tsx)
- [StatusLabel.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/StatusLabel.module.css)
- [StatusLabel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/StatusLabel.tsx)
- [Toggle.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/shared/Toggle.tsx)
- [globals.css](../../packages/keiko-ui/src/app/globals.css)
- [client-only-component.tsx](../../packages/keiko-ui/src/lib/client-only-component.tsx)
- [clipboard.ts](../../packages/keiko-ui/src/lib/clipboard.ts)
- [i18n.tsx](../../packages/keiko-ui/src/lib/i18n.tsx)

# Settings, model roles and MCP

The generic settings study lacks model role, verification, import and authorization lifecycles.

[Usage, cautions and accessibility](../guide.html#settings) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/settings.txt)

- General, language and appearance
- Models, gateway and voice
- MCP setup, import and authorization
- Autonomy, editor profiles and languages

## Model list contrast

Use the inset surface and strong separators between rows. Give a check detail card and
the role selector the same edge as the rows. Keep model notes in secondary text.
Measure the text against its own surface in both themes.

## Migration package 4

- [AskHumanMcpSettings.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/AskHumanMcpSettings.tsx)
- [AutonomySettings.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/AutonomySettings.module.css)
- [AutonomySettings.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/AutonomySettings.tsx)
- [EditorProfilePortability.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/EditorProfilePortability.tsx)
- [EditorProfilesPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/EditorProfilesPanel.tsx)
- [EditorSettingsPanel.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/EditorSettingsPanel.module.css)
- [EditorSettingsPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/EditorSettingsPanel.tsx)
- [KeyboardShortcutsPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/KeyboardShortcutsPanel.tsx)
- [ManagedLanguageSettings.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ManagedLanguageSettings.module.css)
- [ManagedLanguageSettings.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ManagedLanguageSettings.tsx)
- [McpConnectionFeedback.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/McpConnectionFeedback.tsx)
- [McpServerAuthorization.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/McpServerAuthorization.tsx)
- [McpServerAvailability.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/McpServerAvailability.tsx)
- [McpSettingsForm.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/McpSettingsForm.tsx)
- [McpSettingsImport.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/McpSettingsImport.tsx)
- [McpSettingsPanel.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/McpSettingsPanel.module.css)
- [McpSettingsPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/McpSettingsPanel.tsx)
- [ModelSettings.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ModelSettings.module.css)
- [CapabilityDisagreementActions.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/CapabilityDisagreementActions.tsx)
- [ModelSettingsView.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ModelSettingsView.tsx)
- [SettingsIssue.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/SettingsIssue.tsx)
- [SettingsPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/SettingsPanel.tsx)
- [SettingsTabs.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/SettingsTabs.module.css)
- [WorkspaceSnippetsPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/WorkspaceSnippetsPanel.tsx)
- [modelReadiness.ts](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/modelReadiness.ts)
- [ModelRoleControls.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ModelRoleControls.tsx)
- [SearchModelChangeImpact.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/SearchModelChangeImpact.tsx)

# Jira and GitHub Pod connections

Provider pickers, approval and sync need a consistent distinction between saved, verified and usable.

[Usage, cautions and accessibility](../guide.html#connections) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/connections.txt)

- Connection card and editors. Card hints and failed actions use the compact [inline message](../messages.html#inline). A field correction replaces the hint below the control, with a warning glyph and the same accessible description link ([validation](../messages.html#validation)).
- Repository and scope picker
- Approvals, sync and row menu

## Migration package 5

- [AtlassianConnectorsApp.tsx](../../packages/keiko-ui/src/app/atlassian-connectors/AtlassianConnectorsApp.tsx)
- [error.tsx](../../packages/keiko-ui/src/app/atlassian-connectors/error.tsx)
- [layout.tsx](../../packages/keiko-ui/src/app/atlassian-connectors/layout.tsx)
- [page.tsx](../../packages/keiko-ui/src/app/atlassian-connectors/page.tsx)
- [AddConnectorForm.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/AddConnectorForm.tsx)
- [AtlassianConnectorsPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/AtlassianConnectorsPanel.tsx)
- [ConnectDialog.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/ConnectDialog.tsx)
- [ConnectorApprovalsPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/ConnectorApprovalsPanel.tsx)
- [ConnectorCard.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/ConnectorCard.tsx)
- [ConnectorMessage.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/ConnectorMessage.tsx)
- [ConnectorScopeForm.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/ConnectorScopeForm.tsx)
- [ConnectorSyncPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/ConnectorSyncPanel.tsx)
- [ConnectorUpdateForm.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/ConnectorUpdateForm.tsx)
- [GitHubPodCard.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/GitHubPodCard.tsx)
- [GitHubPodConnectionFields.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/GitHubPodConnectionFields.tsx)
- [GitHubPodEditor.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/GitHubPodEditor.tsx)
- [GitHubPodsPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/GitHubPodsPanel.tsx)
- [UnreadList.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/UnreadList.tsx)
- [GitHubRepositoryPicker.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/GitHubRepositoryPicker.tsx)
- [GitHubTokenGuidance.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/GitHubTokenGuidance.tsx)
- [LivePodCard.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/LivePodCard.tsx)
- [Notice.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/Notice.tsx)
- [TextField.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/TextField.tsx)
- [VerifyConnectionStatus.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/VerifyConnectionStatus.tsx)
- [connectors.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/connectors.module.css)
- [sync-summary.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/connectors/sync-summary.tsx)

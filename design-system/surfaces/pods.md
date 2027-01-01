# Knowledge Pods and local sources

Creation, set composition, indexing and local manual updates lack one lifecycle across embedded and full-page routes.

[Usage, cautions and accessibility](../guide.html#pods) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/pods.txt)

- Hub and source picker
- Detail, rename and rebind
- Sets and connector graph
- Manual refresh and jobs
- [Embedding model change and recovery](../patterns.html#embedding-model-change)

## Action rows

The overview uses small shared buttons for the next step, Delete and More. Give the
next step one column width across states. A translated label may wrap to stay legible.
The detail header uses the regular height for all three actions, including More.

## Dialogs

Creation, migration, deletion and connector forms share the native Dialog shell and its
fluid width. The caller manages initial focus, Escape and pending actions. Use the shared
Button for actions and InlineMessage for validation and broad-folder questions.

## Connector forms and Pod cards

Use the compact inline message beside the field or card it describes. A plug marks connection
setup. Use amber for a key the person can correct or a token they can renew. Use the failure
mark when an operation failed. Keep the field description linked to its hint and current
validation message. Live connection cards announce a completed check once in their status row.

## Migration package 5

- [connector-windows-context.tsx](../../packages/keiko-ui/src/app/components/desktop/connector-windows-context.tsx)
- [ConnectorPickerWidget.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/ConnectorPickerWidget.module.css)
- [ConnectorPickerWidget.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/ConnectorPickerWidget.tsx)
- [PodDockToast.module.css](../../packages/keiko-ui/src/app/components/desktop/PodDockToast.module.css)
- [PodDockToast.tsx](../../packages/keiko-ui/src/app/components/desktop/PodDockToast.tsx)
- [broad-folder-confirm.tsx](../../packages/keiko-ui/src/app/local-knowledge/[capsuleId]/broad-folder-confirm.tsx)
- [add-documents.tsx](../../packages/keiko-ui/src/app/local-knowledge/[capsuleId]/add-documents.tsx)
- [capsule-actions.tsx](../../packages/keiko-ui/src/app/local-knowledge/[capsuleId]/capsule-actions.tsx)
- [capsule-detail.tsx](../../packages/keiko-ui/src/app/local-knowledge/[capsuleId]/capsule-detail.tsx)
- [level-glyph.tsx](../../packages/keiko-ui/src/app/local-knowledge/level-glyph.tsx)
- [pod-error-notice.tsx](../../packages/keiko-ui/src/app/local-knowledge/pod-error-notice.tsx)
- [capsule-rename.tsx](../../packages/keiko-ui/src/app/local-knowledge/[capsuleId]/capsule-rename.tsx)
- [pod-run-card.tsx](../../packages/keiko-ui/src/app/local-knowledge/[capsuleId]/pod-run-card.tsx)
- [source-rebind-control.tsx](../../packages/keiko-ui/src/app/local-knowledge/[capsuleId]/source-rebind-control.tsx)
- [capsule-detail.module.css](../../packages/keiko-ui/src/app/local-knowledge/capsule-detail.module.css)
- [capsule-set-compose.tsx](../../packages/keiko-ui/src/app/local-knowledge/capsule-set-compose.tsx)
- [capsule-detail-page-body.tsx](../../packages/keiko-ui/src/app/local-knowledge/capsule/capsule-detail-page-body.tsx)
- [error.tsx](../../packages/keiko-ui/src/app/local-knowledge/capsule/error.tsx)
- [layout.tsx](../../packages/keiko-ui/src/app/local-knowledge/capsule/layout.tsx)
- [page.tsx](../../packages/keiko-ui/src/app/local-knowledge/capsule/page.tsx)
- [connector-graph.tsx](../../packages/keiko-ui/src/app/local-knowledge/connector-graph.tsx)
- [delete-pod-dialog.tsx](../../packages/keiko-ui/src/app/local-knowledge/delete-pod-dialog.tsx)
- [disconnect-dialog.tsx](../../packages/keiko-ui/src/app/local-knowledge/disconnect-dialog.tsx)
- [embedding-migration-panel.module.css](../../packages/keiko-ui/src/app/local-knowledge/embedding-migration-panel.module.css)
- [embedding-migration-panel.tsx](../../packages/keiko-ui/src/app/local-knowledge/embedding-migration-panel.tsx)
- [detail-help.tsx](../../packages/keiko-ui/src/app/local-knowledge/detail-help.tsx)
- [html-manual-pod-refresh.tsx](../../packages/keiko-ui/src/app/local-knowledge/html-manual-pod-refresh.tsx)
- During an ordinary run show the current document number and total from the running job.
  While the total is unknown or all documents have finished, omit the position. The large-file
  card takes over as soon as its checkpoint is available. The Create menu gives the icon,
  label and purpose space to wrap inside the viewport.
- [manual-pod-job-progress.tsx](../../packages/keiko-ui/src/app/local-knowledge/manual-pod-job-progress.tsx)
- [manual-refresh-panel.module.css](../../packages/keiko-ui/src/app/local-knowledge/manual-refresh-panel.module.css)
- [page.tsx](../../packages/keiko-ui/src/app/local-knowledge/page.tsx)
- [pod-drag-handle.tsx](../../packages/keiko-ui/src/app/local-knowledge/pod-drag-handle.tsx)
- [pod-glyphs.tsx](../../packages/keiko-ui/src/app/local-knowledge/pod-glyphs.tsx)
- [pod-icon.tsx](../../packages/keiko-ui/src/app/local-knowledge/pod-icon.tsx)
- [pod-row.module.css](../../packages/keiko-ui/src/app/local-knowledge/pod-row.module.css)
- [pod-row.tsx](../../packages/keiko-ui/src/app/local-knowledge/pod-row.tsx)
- [pod-sync-notice.tsx](../../packages/keiko-ui/src/app/local-knowledge/pod-sync-notice.tsx)
- [set-counts.module.css](../../packages/keiko-ui/src/app/local-knowledge/set-counts.module.css)

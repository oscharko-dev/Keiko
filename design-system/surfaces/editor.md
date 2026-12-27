# Human editor and Monaco

Historical agent surfaces conflict with the ordinary Editor. Runtime, dirty and compare states need a single ownership rule.

[Usage, cautions and accessibility](../guide.html#editor) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/editor.txt)

- Host, groups and tabs
- Monaco surface and status bar
- Breadcrumbs, outline and history
- Conflict, compare and recovery

## Migration package 4

- [EditorStatusBar.tsx](../../packages/keiko-editor/src/components/EditorStatusBar.tsx)
- [EditorStatusStrip.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorStatusStrip.tsx)
- [KeikoCodeEditor.tsx](../../packages/keiko-editor/src/components/KeikoCodeEditor.tsx)
- [KeikoDiffEditor.tsx](../../packages/keiko-editor/src/components/KeikoDiffEditor.tsx)
- [theme-resolver.ts](../../packages/keiko-editor/src/monaco/theme-resolver.ts)
- [theme.ts](../../packages/keiko-editor/src/monaco/theme.ts)
- [EditorMenu.tsx](../../packages/keiko-ui/src/app/components/desktop/EditorMenu.tsx)
- [EditorPaletteHostRegistryContext.tsx](../../packages/keiko-ui/src/app/components/desktop/EditorPaletteHostRegistryContext.tsx)
- [EditorShellActionsContext.tsx](../../packages/keiko-ui/src/app/components/desktop/EditorShellActionsContext.tsx)
- [MultiRootEditorHost.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/MultiRootEditorHost.module.css)
- [MultiRootEditorHost.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/MultiRootEditorHost.tsx)
- [EditorBreadcrumbBar.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorBreadcrumbBar.tsx)
- [EditorConflicts.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorConflicts.module.css)
- [EditorDiffSurface.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorDiffSurface.tsx)
- [EditorDocumentActions.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorDocumentActions.tsx)
- [EditorEmptyState.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorEmptyState.module.css)
- [EditorEmptyState.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorEmptyState.tsx)
- [EditorFileHistoryPanel.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorFileHistoryPanel.module.css)
- [EditorFileHistoryPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorFileHistoryPanel.tsx)
- [EditorGitHunkPeek.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorGitHunkPeek.module.css)
- [EditorGitHunkPeek.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorGitHunkPeek.tsx)
- [EditorOutline.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorOutline.module.css)
- [EditorOutlinePanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorOutlinePanel.tsx)
- [EditorRuntimeWidget.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorRuntimeWidget.module.css)
- [EditorRuntimeWidget.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorRuntimeWidget.tsx)
- [EditorSurface.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorSurface.tsx)
- [EditorSurfaceHost.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorSurfaceHost.tsx)
- [EditorSurfaceLoading.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorSurfaceLoading.tsx)
- [EditorWidget.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorWidget.module.css)
- [EditorWidget.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorWidget.tsx)

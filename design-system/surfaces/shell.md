# Desktop, rails and workspace

The canvas study omits multi-session limits, restore, zoom, clipboard and unavailable roots.

[Usage, cautions and accessibility](../guide.html#shell) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/shell.txt)

- Window frame and rails
  - The Workbench launcher always opens another session within the limit. A pending decision adds
    a separate bell button beside the launcher. Mouse, Enter and Space restore the next waiting
    Workbench in registration order. Repeated activation cycles through waiting windows. The
    button disappears after the last decision clears.
- Canvas and connections
- Workspace switcher, gates and restoration
- Lazy windows and selection

When a Workbench needs a decision, the window count in the footer shows a bell. Open the list
and select the Workbench marked with the attention message to restore it or bring it forward.
Each waiting window has its own message. The rail button still opens a new Workbench.

## Migration package 1

- [AppShell.module.css](../../packages/keiko-ui/src/app/components/desktop/AppShell.module.css)
- [AppShell.tsx](../../packages/keiko-ui/src/app/components/desktop/AppShell.tsx)
- [Footer.module.css](../../packages/keiko-ui/src/app/components/desktop/Footer.module.css)
- [Footer.tsx](../../packages/keiko-ui/src/app/components/desktop/Footer.tsx)
- [Header.module.css](../../packages/keiko-ui/src/app/components/desktop/Header.module.css)
- [Header.tsx](../../packages/keiko-ui/src/app/components/desktop/Header.tsx)
- [KeikoDesktop.tsx](../../packages/keiko-ui/src/app/components/desktop/KeikoDesktop.tsx)
- [LeftRail.module.css](../../packages/keiko-ui/src/app/components/desktop/LeftRail.module.css)
- [LeftRail.tsx](../../packages/keiko-ui/src/app/components/desktop/LeftRail.tsx)
- [RightRail.tsx](../../packages/keiko-ui/src/app/components/desktop/RightRail.tsx)
- [TaskWorkspaceManager.module.css](../../packages/keiko-ui/src/app/components/desktop/TaskWorkspaceManager.module.css)
- [TaskWorkspaceManager.tsx](../../packages/keiko-ui/src/app/components/desktop/TaskWorkspaceManager.tsx)
- [TaskWorkspaceSwitcher.module.css](../../packages/keiko-ui/src/app/components/desktop/TaskWorkspaceSwitcher.module.css)
- [Workspace.tsx](../../packages/keiko-ui/src/app/components/desktop/Workspace.tsx)
- [ConnectAnnouncer.tsx](../../packages/keiko-ui/src/app/components/desktop/ConnectAnnouncer.tsx)
- [WorkspaceAnnouncements.tsx](../../packages/keiko-ui/src/app/components/desktop/WorkspaceAnnouncements.tsx)
- [WorkspaceWords.tsx](../../packages/keiko-ui/src/app/components/desktop/WorkspaceWords.tsx)
- [WorkspaceClipboardStatus.module.css](../../packages/keiko-ui/src/app/components/desktop/WorkspaceClipboardStatus.module.css)
- [WorkspaceControls.module.css](../../packages/keiko-ui/src/app/components/desktop/WorkspaceControls.module.css)
- [WorkspacePersistenceBoundary.tsx](../../packages/keiko-ui/src/app/components/desktop/WorkspacePersistenceBoundary.tsx)
- [WorkspaceReplaceBufferContext.tsx](../../packages/keiko-ui/src/app/components/desktop/WorkspaceReplaceBufferContext.tsx)
- [WorkspaceRestorationNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/WorkspaceRestorationNotice.tsx)
- [WorkspaceSelection.module.css](../../packages/keiko-ui/src/app/components/desktop/WorkspaceSelection.module.css)
- [WorkspaceShader.tsx](../../packages/keiko-ui/src/app/components/desktop/WorkspaceShader.tsx)
- [ActiveWorkspaceContext.tsx](../../packages/keiko-ui/src/app/components/desktop/context/ActiveWorkspaceContext.tsx)
- [interactionGuards.ts](../../packages/keiko-ui/src/app/components/desktop/interactionGuards.ts)
- [BoundRootTarget.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/BoundRootTarget.module.css)
- [BoundRootTarget.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/BoundRootTarget.tsx)
- [ManagedTaskWorkspaceGate.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/ManagedTaskWorkspaceGate.tsx)
- [SelectionAwareWorkspaceHosts.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/SelectionAwareWorkspaceHosts.tsx)
- [StagePlaceholder.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/StagePlaceholder.tsx)
- [WindowChunkFallback.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/WindowChunkFallback.tsx)
- [MissingWindow.tsx](../../packages/keiko-ui/src/app/components/desktop/windows/MissingWindow.tsx)
- [ManagedTaskWorkspaceUnavailable.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/ManagedTaskWorkspaceUnavailable.module.css)
- [ManagedTaskWorkspaceUnavailable.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/ManagedTaskWorkspaceUnavailable.tsx)
- [index.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/index.tsx)
- [repositoryHosts.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/repositoryHosts.tsx)
- [windowChunks.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/windowChunks.tsx)
- [ConnectionsLayer.tsx](../../packages/keiko-ui/src/app/components/desktop/windows/ConnectionsLayer.tsx)
- [ConnectionFlow.module.css](../../packages/keiko-ui/src/app/components/desktop/windows/ConnectionFlow.module.css)
- [WindowFrame.tsx](../../packages/keiko-ui/src/app/components/desktop/windows/WindowFrame.tsx)
- [WindowsRegistry.ts](../../packages/keiko-ui/src/app/components/desktop/windows/WindowsRegistry.ts)
- [interfaceOffer.ts](../../packages/keiko-ui/src/app/components/desktop/windows/interfaceOffer.ts)
- [workspace-appearance.ts](../../packages/keiko-ui/src/app/components/desktop/workspace-appearance.ts)

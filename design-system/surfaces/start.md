# Launch, pairing and recovery

The original sign-in study missed the local browser handoff, first paint, browser connection and chunk failure.

[Usage, cautions and accessibility](../guide.html#start) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/start.txt)

- Launch and boot
- [Browser connection](../flows.html#auth) and install. The desktop notice uses the trusted launcher. The source inventory includes a legacy dialog that the notice does not open.
- Shell boundary and dynamic chunks

## Migration package 1

- [browser-handoff-page.ts](../../packages/keiko-security/src/browser-handoff-page.ts)
- [ClientDiagnosticsRoot.tsx](../../packages/keiko-ui/src/app/ClientDiagnosticsRoot.tsx)
- [AppBootPlaceholder.tsx](../../packages/keiko-ui/src/app/components/desktop/AppBootPlaceholder.tsx)
- [AppDataNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/AppDataNotice.tsx)
- [DamagedDataNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/DamagedDataNotice.tsx)
- [AppShellBoundary.module.css](../../packages/keiko-ui/src/app/components/desktop/AppShellBoundary.module.css)
- [AppShellBoundary.tsx](../../packages/keiko-ui/src/app/components/desktop/AppShellBoundary.tsx)
- [FirstRunGatewaySetup.tsx](../../packages/keiko-ui/src/app/components/desktop/modals/FirstRunGatewaySetup.tsx)
- [DynamicChunkLoadFailure.tsx](../../packages/keiko-ui/src/app/components/desktop/DynamicChunkLoadFailure.tsx)
- [LazyPairedBrowserBoundary.tsx](../../packages/keiko-ui/src/app/components/desktop/LazyPairedBrowserBoundary.tsx)
- [PairedBrowserBoundary.tsx](../../packages/keiko-ui/src/app/components/desktop/PairedBrowserBoundary.tsx)
- [MissingPartFallback.tsx](../../packages/keiko-ui/src/app/components/desktop/MissingPartFallback.tsx)
- [MissingPartNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/MissingPartNotice.tsx)
- [RegistryLoginNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/RegistryLoginNotice.tsx)
- [ShellFailureNotices.tsx](../../packages/keiko-ui/src/app/components/desktop/ShellFailureNotices.tsx)
- [BrowserApproval.module.css](../../packages/keiko-ui/src/app/components/desktop/browser/BrowserApproval.module.css)
- [BrowserApprovalDialog.tsx](../../packages/keiko-ui/src/app/components/desktop/browser/BrowserApprovalDialog.tsx)
- [BrowserApprovalNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/browser/BrowserApprovalNotice.tsx)
- [BrowserApprovalSettings.tsx](../../packages/keiko-ui/src/app/components/desktop/browser/BrowserApprovalSettings.tsx)
- [InstallBanner.tsx](../../packages/keiko-ui/src/app/components/desktop/install/InstallBanner.tsx)
- [page.tsx](../../packages/keiko-ui/src/app/launch/page.tsx)
- [layout.tsx](../../packages/keiko-ui/src/app/layout.tsx)
- [page.tsx](../../packages/keiko-ui/src/app/page.tsx)

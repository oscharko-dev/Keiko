import dynamic from "next/dynamic";
import { SearchModelSettingsContext } from "../../../local-knowledge/search-model-settings-context";
import { clientOnlyComponent } from "@/lib/client-only-component";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import type { ReactNode } from "react";
import type { Chat } from "@/lib/types";
import { registerWindowRender } from "../windows/WindowsRegistry";
import type { WindowRenderContext } from "../windows/WindowsRegistry";
import { useChatSessionContext } from "../context/ChatSessionContext";
import { requestGatewaySetup } from "./shared/gatewaySetupBus";
import type { AgentRunCfg } from "./cards/AgentRunWidget";
import type { SettingsInitialTab } from "./panels/SettingsPanel";
import { str } from "./windowCfg";
import { windowChunkFallback, windowChunks } from "./windowChunks";

export { resolveBoundRoot } from "./windowCfg";

const {
  ChatWindowSessionHost,
  ChatHistoryPanel,
  PromptEnhancerPanel,
  InspectorPanel,
  TimelinePanel,
  SettingsPanel,
  UpdateWindow,
  CodingWorkbenchWindowHost: CodingWorkbenchWindow,
  WorkspaceTrustPanel,
  AgentRunWidget,
  AtlassianConnectorsPanel,
  ConnectorPickerWidget,
  PdfCitationPreviewWindow,
  FigmaSnapshotWindow,
  FigmaJsonSourceWindow,
  FigmaImageSourceWindow,
  QiHubWindowHost,
  QiRunWindowHost,
  RelationshipsView,
  MemoriaVivaWindow,
  ConnectorGraph,
} = windowChunks({
  ChatWindowSessionHost: () => import("./SelectionAwareWorkspaceHosts"),
  ChatHistoryPanel: () => import("./panels/ChatHistoryPanel"),
  PromptEnhancerPanel: () => import("./panels/PromptEnhancerPanel"),
  InspectorPanel: () => import("./panels/InspectorPanel"),
  TimelinePanel: () => import("./panels/TimelinePanel"),
  SettingsPanel: () => import("./panels/SettingsPanel"),
  UpdateWindow: () => import("../update/UpdateWindow"),
  CodingWorkbenchWindowHost: () => import("./coding-workbench/CodingWorkbenchWindowHost"),
  WorkspaceTrustPanel: () => import("../workspace-trust/WorkspaceTrustPanel"),
  AgentRunWidget: () => import("./cards/AgentRunWidget"),
  AtlassianConnectorsPanel: () => import("./connectors/AtlassianConnectorsPanel"),
  ConnectorPickerWidget: () => import("./cards/ConnectorPickerWidget"),
  PdfCitationPreviewWindow: () => import("./cards/PdfCitationPreviewWindow"),
  FigmaSnapshotWindow: () => import("./figma/FigmaSnapshotWindow"),
  FigmaJsonSourceWindow: () => import("./figma/FigmaJsonSourceWindow"),
  FigmaImageSourceWindow: () => import("./figma/FigmaImageSourceWindow"),
  QiHubWindowHost: () => import("./quality-intelligence/QiHubWindowHost"),
  QiRunWindowHost: () => import("./quality-intelligence/QiRunWindowHost"),
  RelationshipsView: () => import("../../../relationships/RelationshipsView"),
  MemoriaVivaWindow: () => import("../../../memoriaviva/components/MemoriaVivaWindow"),
  ConnectorGraph: () => import("../../../local-knowledge/connector-graph"),
});

const CodingHistoryWindowHost = dynamic(
  () => import("./coding-workbench/CodingHistoryPanel").then((mod) => mod.CodingHistoryWindowHost),
  { ssr: false },
);

// Files, editor, Git, search, problems and debug windows share the repository-root layer. It loads
// with the first of them, without Suspense, so an opening file never waits out React's reveal
// throttle (D12 B4, #4673).
const RepositoryWindowHost = clientOnlyComponent(
  () => import("./repositoryHosts").then((mod) => mod.RepositoryWindowHost),
  { loading: windowChunkFallback },
);

function stringArrayJson(cfg: Record<string, unknown>, key: string): readonly string[] {
  const raw = str(cfg, key);
  if (raw === undefined || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => value.trim());
  } catch {
    return [];
  }
}

function toAgentCfg(cfg: Record<string, unknown>): AgentRunCfg {
  const out: AgentRunCfg = {};
  const workflow = str(cfg, "workflow");
  if (workflow !== undefined) out.workflow = workflow;
  const model = str(cfg, "model");
  if (model !== undefined) out.model = model;
  const runId = str(cfg, "runId");
  if (runId !== undefined) out.runId = runId;
  const workspaceRoot = str(cfg, "workspaceRoot");
  if (workspaceRoot !== undefined) out.workspaceRoot = workspaceRoot;
  return out;
}

registerWindowRender("chat", (cfg, ctx) => <ChatWindowSessionHost cfg={cfg} ctx={ctx} />);
registerWindowRender("chatHistory", (_cfg, ctx) => (
  <ChatHistoryPanel
    openChatWindow={(chat: Chat) => {
      ctx.openWindow("chat", {
        chatId: chat.id,
        projectPath: chat.projectPath,
        title: chat.title,
      });
    }}
  />
));
registerWindowRender("promptEnhancer", (_cfg, ctx) => (
  <PromptEnhancerPanel
    connectedRoot={ctx.linkedRoot}
    connectedFilePath={ctx.linkedFilePath ?? null}
    connectedRoots={ctx.linkedRoots}
  />
));
registerWindowRender("search", (cfg, ctx) => (
  <RepositoryWindowHost kind="search" cfg={cfg} ctx={ctx} />
));
registerWindowRender("inspector", () => <InspectorPanel />);
registerWindowRender("activity", () => <TimelinePanel />);

function settingsInitialTab(value: unknown): SettingsInitialTab | undefined {
  return value === "mcp" || value === "models" || value === "editor" ? value : undefined;
}

function SettingsPanelSessionHost({
  ctx,
  initialTab,
}: {
  readonly ctx: WindowRenderContext;
  readonly initialTab?: SettingsInitialTab | undefined;
}): ReactNode {
  const { activeProject } = useChatSessionContext();
  return (
    <SettingsPanel
      initialTab={initialTab}
      onInitialTabHandled={() => {
        ctx.updateCfg({ initialTab: undefined });
      }}
      root={ctx.activeRoot ?? ctx.linkedRoot ?? activeProject?.path ?? undefined}
      openUpdatesWindow={() => ctx.openWindow("updates", { entrypoint: "settings" })}
      openWorkspaceTrust={() => ctx.openWindow("workspaceTrust")}
    />
  );
}

registerWindowRender("settings", (cfg, ctx) => (
  <SettingsPanelSessionHost ctx={ctx} initialTab={settingsInitialTab(cfg.initialTab)} />
));
registerWindowRender("workspaceTrust", () => <WorkspaceTrustPanel />);
registerWindowRender("updates", () => <UpdateWindow />);
// The window's configuration owns the open pod page, so a reload brings back the same view.
registerWindowRender("localKnowledge", (cfg, ctx) => (
  <SearchModelSettingsContext.Provider
    value={() => ctx.openWindow("settings", { initialTab: "models" })}
  >
    <ConnectorGraph
      showBackToWorkspace={false}
      openPod={{
        id: (str(cfg, "openPodId") ?? null) as KnowledgeCapsuleId | null,
        onChange: (id) => ctx.updateCfg({ openPodId: id ?? undefined }),
      }}
      onOpenModelSettings={() => ctx.openWindow("settings", { initialTab: "models" })}
    />
  </SearchModelSettingsContext.Provider>
));
// Issue #2213 (Epic #2092, ADR-0126) — workspace Problems panel; jump-to-line via ctx.openEditorFile.
registerWindowRender("problems", (cfg, ctx) => (
  <RepositoryWindowHost kind="problems" cfg={cfg} ctx={ctx} />
));
registerWindowRender("debug", (cfg, ctx) => (
  <RepositoryWindowHost kind="debug" cfg={cfg} ctx={ctx} />
));
registerWindowRender("files", (cfg, ctx) => (
  <RepositoryWindowHost kind="files" cfg={cfg} ctx={ctx} />
));
registerWindowRender("editor", (cfg, ctx) => (
  <RepositoryWindowHost kind="editor" cfg={cfg} ctx={ctx} />
));
registerWindowRender("governedGit", (cfg, ctx) => (
  <RepositoryWindowHost kind="governedGit" cfg={cfg} ctx={ctx} />
));
registerWindowRender("governedPullRequest", (cfg, ctx) => (
  <RepositoryWindowHost kind="governedPullRequest" cfg={cfg} ctx={ctx} />
));
registerWindowRender("pdfCitationPreview", (cfg, ctx) => (
  <PdfCitationPreviewWindow cfg={cfg} updateCfg={ctx.updateCfg} windowId={ctx.windowId} />
));

// Epic #270 — Quality Intelligence. The hub is a singleton tool window; selecting/finishing a run
// opens a `qiRun` result card on the canvas (one per run, keyed by cfg.runId).
registerWindowRender("quality", (_cfg, ctx) => <QiHubWindowHost ctx={ctx} />);
registerWindowRender("qiRun", (cfg, ctx) => <QiRunWindowHost cfg={cfg} ctx={ctx} />);

// Epic #532 — Relationship engine hub. Singleton tool window mirroring the QI hub: the governed
// relationship graph lives inside the Workspace, not as a full-page route.
registerWindowRender("relationships", () => <RelationshipsView />);

registerWindowRender("codingHistory", (_cfg, ctx) => <CodingHistoryWindowHost context={ctx} />);
registerWindowRender("coding", (cfg, ctx) => <CodingWorkbenchWindow cfg={cfg} context={ctx} />);
registerWindowRender("agents", (cfg, ctx) => (
  <AgentRunWidget
    cfg={toAgentCfg(cfg)}
    linkedRoot={ctx.linkedRoot}
    linkedFilePath={ctx.linkedFilePath}
  />
));
registerWindowRender("memoria", () => <MemoriaVivaWindow />);
// Issues #2950/#3108 — the former prototype integration/twin state is gone. This shipped window
// renders the existing BFF-owned connector, scope, sync, and approval surface from ADR-0128.
registerWindowRender("integ", () => <AtlassianConnectorsPanel />);
// Epic #750 #756 — Figma Snapshot Workspace window. snapshotRunId is persisted into cfg by the
// component after a successful build so the connected QI hub can read it via linkedFigmaSnapshotRunIds.
registerWindowRender("figma", (cfg, ctx) => {
  const snapshotRunId = str(cfg, "snapshotRunId");
  const selectedScreenIds = stringArrayJson(cfg, "selectedScreenIdsJson");
  const selectedScreenName = str(cfg, "selectedScreenName");
  return (
    <FigmaSnapshotWindow
      sourceWindowId={ctx.windowId}
      snapshotRunId={snapshotRunId}
      selectedScreenIds={selectedScreenIds}
      selectedScreenName={selectedScreenName}
      openScreenSource={({
        snapshotRunId: runId,
        screenId,
        name,
      }: {
        readonly snapshotRunId: string;
        readonly screenId: string;
        readonly name: string;
      }) => {
        ctx.openWindow("figmaView", {
          snapshotRunId: runId,
          selectedScreenIdsJson: JSON.stringify([screenId]),
          selectedScreenName: name,
        });
      }}
      // Issue #1399: deep-link a PAT/credential error straight to the Figma access-token settings.
      openTokenSettings={() => {
        requestGatewaySetup();
        ctx.openWindow("settings");
      }}
      updateCfg={(patch: Record<string, string | number | boolean | undefined>) => {
        ctx.updateCfg(patch);
      }}
    />
  );
});

registerWindowRender("figmaView", (cfg, ctx) => {
  const snapshotRunId = str(cfg, "snapshotRunId");
  const selectedScreenIds = stringArrayJson(cfg, "selectedScreenIdsJson");
  const selectedScreenName = str(cfg, "selectedScreenName");
  return (
    <FigmaSnapshotWindow
      key={snapshotRunId}
      viewSource
      sourceWindowId={ctx.windowId}
      snapshotRunId={snapshotRunId}
      selectedScreenIds={selectedScreenIds}
      selectedScreenName={selectedScreenName}
      // Issue #1399: deep-link a PAT/credential error straight to the Figma access-token settings.
      openTokenSettings={() => {
        requestGatewaySetup();
        ctx.openWindow("settings");
      }}
      updateCfg={(patch: Record<string, string | number | boolean | undefined>) => {
        ctx.updateCfg(patch);
      }}
    />
  );
});

registerWindowRender("figmaJson", (cfg) => {
  const snapshotRunId = str(cfg, "snapshotRunId");
  const screenId = str(cfg, "screenId");
  const selectedScreenName = str(cfg, "selectedScreenName");
  return (
    <FigmaJsonSourceWindow
      snapshotRunId={snapshotRunId}
      screenId={screenId}
      screenName={selectedScreenName}
    />
  );
});

registerWindowRender("figmaImage", (cfg) => {
  const snapshotRunId = str(cfg, "snapshotRunId");
  const imageSrc = str(cfg, "imageSrc");
  const selectedScreenName = str(cfg, "selectedScreenName");
  return (
    <FigmaImageSourceWindow
      snapshotRunId={snapshotRunId}
      imageSrc={imageSrc}
      screenName={selectedScreenName}
    />
  );
});

// Epic #189 Slice 3 M2 — connector picker window. updateCfg persists selectedKind/selectedId into
// the window's cfg so the relationship-edge binding (M3) can read the selection.
registerWindowRender("connector", (cfg, ctx) => {
  const presentation = str(cfg, "presentation");
  const selectedKind = str(cfg, "selectedKind");
  const selectedId = str(cfg, "selectedId");
  const selectedLabel = str(cfg, "selectedLabel");
  const selectedState = str(cfg, "selectedState");
  return (
    <ConnectorPickerWidget
      presentation={presentation}
      selectedKind={selectedKind}
      selectedId={selectedId}
      selectedLabel={selectedLabel}
      selectedState={selectedState}
      onSelect={(patch: { selectedKind: string; selectedId: string }) => {
        ctx.updateCfg(patch);
      }}
      onManageConnectors={() => {
        ctx.openWindow("localKnowledge");
      }}
    />
  );
});

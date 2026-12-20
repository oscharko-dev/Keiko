"use client";

import type { ReactNode } from "react";
import type { WindowCfgRecord, WindowRenderContext } from "../windows/WindowsRegistry";
import { HelpWindow } from "./HelpWindow";
import { isHelpTopic } from "./helpTopics";
import { openWindowHelp } from "./openWindowHelp";

export function HelpWindowHost({
  cfg,
  ctx,
}: {
  readonly cfg: WindowCfgRecord;
  readonly ctx: WindowRenderContext;
}): ReactNode {
  return (
    <HelpWindow
      topic={cfg.topic}
      sourceWindowId={typeof cfg.sourceWindowId === "string" ? cfg.sourceWindowId : null}
      onTopicChange={(topic) => {
        // One Help window per topic: a guide links to another topic's window. A window restored
        // without a known topic shows the chooser and becomes the chosen guide itself.
        if (isHelpTopic(cfg.topic)) openWindowHelp({ add: ctx.openWindow }, topic, "guide");
        else ctx.updateCfg({ topic });
      }}
      onAskChat={() => {
        ctx.openWindow("chat");
      }}
      onOpenModelSettings={() => {
        ctx.openWindow("settings", { initialTab: "models" });
      }}
    />
  );
}

import dynamic from "next/dynamic";
import { createWindowChunkFallback } from "../widgets/WindowChunkFallback";

export const LazyHelpWindowHost = dynamic(
  () => import("./helpModule").then((module) => module.HelpWindowHost),
  { ssr: false, loading: createWindowChunkFallback("window chunk") }, // i18n-exempt: diagnostic stage id, never rendered
);

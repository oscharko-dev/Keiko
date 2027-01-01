// The connectors page lives outside the desktop shell, so nothing above it provides the chosen
// language (FU-1223-04.45). The segment layout does it, because Next nests layout > error > page:
// the page and its error surface both read the locale from here.

import type { ReactNode } from "react";

import { I18nProvider } from "@/lib/i18n";

export default function AtlassianConnectorsLayout({
  children,
}: {
  readonly children: ReactNode;
}): ReactNode {
  return <I18nProvider>{children}</I18nProvider>;
}

"use client";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { McpSettingsSnapshot } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  gatewayMappedMcpServerEligibility,
  type GatewayMappedMcpServerEligibility,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { bffFetchJson } from "@/lib/http";
import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
} from "@/lib/coding-app-session-client";

/** One enabled Settings server, with connection health and mapped-runtime eligibility. */
export interface McpServerChoice {
  readonly name: string;
  readonly state: "connected" | "attention" | "idle";
  readonly mappedEligibility?: GatewayMappedMcpServerEligibility | "unavailable" | undefined;
}

function serverChoices(snapshot: McpSettingsSnapshot): readonly McpServerChoice[] {
  return snapshot.servers
    .filter((server) => server.enabled)
    .map((server): McpServerChoice => {
      const connection = snapshot.connections?.find((entry) => entry.name === server.name);
      const connectionState = connection?.state === "connected" ? "connected" : "idle";
      const state =
        connection?.authentication === "required" || connection?.state === "failed"
          ? "attention"
          : connectionState;
      return {
        name: server.name,
        state,
        mappedEligibility: gatewayMappedMcpServerEligibility(server),
      };
    });
}

function readMcpServers(signal: AbortSignal): Promise<McpSettingsSnapshot> {
  return bffFetchJson<McpSettingsSnapshot>("/api/mcp/servers", { signal });
}

type McpCatalogRequest = { readonly version: number; readonly redemptions: number };

interface McpCatalogRead {
  readonly servers?: readonly McpServerChoice[];
  readonly failed?: boolean;
  readonly request?: McpCatalogRequest;
}

export type McpServerCatalogStatus = "checking" | "confirmed" | "failed";

interface McpServerChoices {
  readonly servers: readonly McpServerChoice[];
  readonly loading: boolean;
  readonly failed: boolean;
  readonly catalogStatus: McpServerCatalogStatus;
  readonly reload: () => void;
  readonly admitMappedPick: (name: string) => boolean;
}

function catalogStatus(
  read: McpCatalogRead,
  request: McpCatalogRequest | null,
): McpServerCatalogStatus {
  if (request === null || request !== read.request) return "checking";
  return read.failed === true ? "failed" : "confirmed";
}

/**
 * The central MCP owner's enabled servers, read once per mount and again on reload. The mapped
 * chooser grants a new pick from the current request only. Prior rows remain in view during a read.
 */
export function useMcpServerChoices(fetchSnapshot = readMcpServers): McpServerChoices {
  const [state, setState] = useState<McpCatalogRead>({});
  const [version, setVersion] = useState(0);
  const redemptions = useCodingAppSessionRedemptions();
  const request = useMemo(
    (): McpCatalogRequest => ({ version, redemptions }),
    [version, redemptions],
  );
  const active = useRef<McpCatalogRequest | null>(null);
  const latest = useRef(state);
  useLayoutEffect(() => {
    active.current = request;
    return (): void => {
      active.current = null;
    };
  }, [request]);

  const read = useEffectEvent((signal: AbortSignal) => fetchSnapshot(signal));
  useEffect(() => {
    const controller = new AbortController();
    const publish = (next: McpCatalogRead): void => {
      if (controller.signal.aborted || active.current !== request) return;
      latest.current = next;
      setState(next);
    };
    void codingAppSessionPairingSettled(controller.signal)
      .then(() => read(controller.signal))
      .then((snapshot) => publish({ servers: serverChoices(snapshot), request }))
      .catch(() => publish({ ...latest.current, request, failed: true }));
    return (): void => controller.abort();
  }, [request]);

  return {
    servers: state.servers ?? [],
    loading: state.servers === undefined && state.failed !== true,
    failed: state.failed === true,
    catalogStatus: catalogStatus(state, request),
    reload: (): void => {
      active.current = null;
      setVersion((value) => value + 1);
    },
    admitMappedPick: (name): boolean =>
      catalogStatus(latest.current, active.current) === "confirmed" &&
      latest.current.servers?.some(
        (choice) => choice.name === name && choice.mappedEligibility === "eligible",
      ) === true,
  };
}

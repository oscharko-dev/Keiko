"use client";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  McpServerConnectionView,
  McpSettingsSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  gatewayMappedMcpServerEligibility,
  type GatewayMappedMcpServerEligibility,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { bffFetchJson } from "@/lib/http";
import { withList } from "@/lib/list-answer";
import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
} from "@/lib/coding-app-session-client";
import { reportConnectorListFailure } from "./connectorListFailure";

const initialMutationState = { pending: 0 };
let mutationState = initialMutationState;
const listeners = new Set<() => void>();

function subscribeToMcpSettingsChanges(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function mcpSettingsMutationState(): Readonly<typeof initialMutationState> {
  return mutationState;
}

function initialMcpSettingsMutationState(): Readonly<typeof initialMutationState> {
  return initialMutationState;
}

function changePending(by: number): void {
  mutationState = { pending: mutationState.pending + by };
  for (const listener of listeners) listener();
}

/** Every choice read must start after the last in-flight Settings write has settled. */
export async function withMcpSettingsChange<T>(change: () => Promise<T>): Promise<T> {
  changePending(1);
  try {
    return await change();
  } finally {
    changePending(-1);
  }
}

/** Refresh snapshots after connection health settles without holding the write barrier. */
export function notifyMcpCatalogChanged(): void {
  changePending(0);
}

export function writeMcpSettings<T>(path: string, init: RequestInit): Promise<T> {
  return withMcpSettingsChange(() => bffFetchJson<T>(path, init));
}

/** One enabled Settings server, with connection health and mapped-runtime eligibility. */
export interface McpServerChoice {
  readonly windowsTracked?: true;
  readonly name: string;
  readonly state: "connected" | "attention" | "idle";
  readonly mappedEligibility?: GatewayMappedMcpServerEligibility | "unavailable" | undefined;
}

function choiceState(connection: McpServerConnectionView | undefined): McpServerChoice["state"] {
  if (connection?.authentication === "required" || connection?.state === "failed")
    return "attention";
  return connection?.state === "connected" ? "connected" : "idle";
}

function serverChoices(snapshot: McpSettingsSnapshot): readonly McpServerChoice[] {
  return snapshot.servers
    .filter((server) => server.enabled)
    .map((server): McpServerChoice => {
      const connection = snapshot.connections?.find((entry) => entry.name === server.name);
      const state = choiceState(connection);
      return {
        name: server.name,
        state,
        ...(connection?.windowsTracked === true && state === "connected"
          ? { windowsTracked: true as const }
          : {}),
        mappedEligibility: gatewayMappedMcpServerEligibility(server),
      };
    });
}

function mcpSnapshot(value: unknown): McpSettingsSnapshot {
  const snapshot = withList<McpSettingsSnapshot>(value, "servers", "name");
  return snapshot.connections === undefined
    ? snapshot
    : withList<McpSettingsSnapshot>(snapshot, "connections", "name");
}

/** The one read of the central MCP list, for the choosers and for Settings. */
export function readMcpServers(signal: AbortSignal): Promise<McpSettingsSnapshot> {
  return bffFetchJson<McpSettingsSnapshot>(
    "/api/mcp/servers",
    { signal },
    { validator: (_path, value) => mcpSnapshot(value) },
  );
}

type McpCatalogRequest = {
  readonly version: number;
  readonly redemptions: number;
  readonly mutation: ReturnType<typeof mcpSettingsMutationState>;
};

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
  if (request === null || request !== read.request || !canReadCatalog(request)) return "checking";
  return read.failed === true ? "failed" : "confirmed";
}

function canReadCatalog(request: McpCatalogRequest): boolean {
  return request.mutation.pending === 0 && request.mutation === mcpSettingsMutationState();
}

function useMcpCatalogRequest(version: number): McpCatalogRequest {
  const redemptions = useCodingAppSessionRedemptions();
  const mutation = useSyncExternalStore(
    subscribeToMcpSettingsChanges,
    mcpSettingsMutationState,
    initialMcpSettingsMutationState,
  );
  return useMemo(
    (): McpCatalogRequest => ({ version, redemptions, mutation }),
    [version, redemptions, mutation],
  );
}

function useReadMcpCatalog(
  request: McpCatalogRequest,
  active: { readonly current: McpCatalogRequest | null },
  latest: { readonly current: McpCatalogRead },
  publish: (next: McpCatalogRead) => void,
  fetchSnapshot: typeof readMcpServers,
): void {
  const read = useEffectEvent((signal: AbortSignal) => fetchSnapshot(signal));
  useEffect(() => {
    if (!canReadCatalog(request)) return;
    const controller = new AbortController();
    const current = (): boolean =>
      !controller.signal.aborted && active.current === request && canReadCatalog(request);
    void codingAppSessionPairingSettled(controller.signal)
      .then(async () => {
        if (controller.signal.aborted || !canReadCatalog(request)) return;
        const snapshot = await read(controller.signal);
        if (current()) publish({ servers: serverChoices(snapshot), request });
      })
      .catch((error: unknown) => {
        if (!current()) return;
        reportConnectorListFailure("MCP servers", error);
        publish({ ...latest.current, request, failed: true });
      });
    return (): void => controller.abort();
  }, [request, active, latest, publish]);
}

/**
 * The central MCP owner's enabled servers, read on mount, reload and after Settings writes. The mapped
 * chooser grants a new pick from the current request only. Prior rows remain in view during a read.
 */
export function useMcpServerChoices(fetchSnapshot = readMcpServers): McpServerChoices {
  const [state, setState] = useState<McpCatalogRead>({});
  const [version, setVersion] = useState(0);
  const request = useMcpCatalogRequest(version);
  const active = useRef<McpCatalogRequest | null>(null);
  const latest = useRef(state);
  useLayoutEffect(() => {
    active.current = request;
    return (): void => {
      active.current = null;
    };
  }, [request]);

  const publish = useCallback((next: McpCatalogRead): void => {
    latest.current = next;
    setState(next);
  }, []);
  useReadMcpCatalog(request, active, latest, publish, fetchSnapshot);

  const status = catalogStatus(state, request);
  return {
    servers: state.servers ?? [],
    // A quiet refresh keeps the rows of the last good read; a first read, and a new one after a
    // failure, say that they run.
    loading: status === "checking" && (state.servers === undefined || state.failed === true),
    failed: status === "failed",
    catalogStatus: status,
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

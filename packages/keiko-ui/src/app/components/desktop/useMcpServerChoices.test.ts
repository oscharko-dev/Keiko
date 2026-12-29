import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  McpServerConnectionView,
  McpServerDefinition,
  McpSettingsSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  codingAppSessionPairingSettled,
  notifyCodingAppSessionChanged,
} from "@/lib/coding-app-session-client";
import { useMcpServerChoices } from "./useMcpServerChoices";

vi.mock("@/lib/coding-app-session-client", async (original) => ({
  ...(await original<typeof import("@/lib/coding-app-session-client")>()),
  codingAppSessionPairingSettled: vi.fn(),
}));
const http = vi.hoisted(() => ({ bffFetchJson: vi.fn() }));
vi.mock("@/lib/http", async (original) => ({
  ...(await original<typeof import("@/lib/http")>()),
  bffFetchJson: http.bffFetchJson,
}));

function server(name: string, enabled = true): McpServerDefinition {
  return {
    name,
    description: undefined,
    enabled,
    transport: { kind: "remote", url: "https://mcp.example.invalid/" },
    tools: { list: "read" },
  };
}
function connection(
  name: string,
  state: McpServerConnectionView["state"],
  authentication?: McpServerConnectionView["authentication"],
): McpServerConnectionView {
  return {
    name,
    state,
    toolCount: null,
    ...(authentication === undefined ? {} : { authentication }),
  };
}
function snapshot(
  servers: readonly McpServerDefinition[],
  connections?: readonly McpServerConnectionView[],
): McpSettingsSnapshot {
  return {
    revision: "rev-1",
    servers,
    ...(connections === undefined ? {} : { connections }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(codingAppSessionPairingSettled).mockResolvedValue(true);
});

describe("useMcpServerChoices", () => {
  it("starts loading and maps only enabled servers to their connection state", async () => {
    const fetchSnapshot = vi
      .fn()
      .mockResolvedValue(
        snapshot(
          [
            server("wiki"),
            server("disabled", false),
            server("auth"),
            server("broken"),
            server("quiet"),
            server("starting"),
            server("unreported"),
          ],
          [
            connection("wiki", "connected"),
            connection("disabled", "connected"),
            connection("auth", "connected", "required"),
            connection("broken", "failed"),
            connection("quiet", "idle", "none"),
            connection("starting", "connecting", "authorized"),
          ],
        ),
      );
    const { result } = renderHook(() => useMcpServerChoices(fetchSnapshot));
    expect(result.current).toMatchObject({ servers: [], loading: true, failed: false });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.failed).toBe(false);
    expect(result.current.servers).toEqual([
      { name: "wiki", state: "connected", mappedEligibility: "eligible" },
      { name: "auth", state: "attention", mappedEligibility: "eligible" },
      { name: "broken", state: "attention", mappedEligibility: "eligible" },
      { name: "quiet", state: "idle", mappedEligibility: "eligible" },
      { name: "starting", state: "idle", mappedEligibility: "eligible" },
      { name: "unreported", state: "idle", mappedEligibility: "eligible" },
    ]);
    expect(fetchSnapshot).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  });

  it("treats a snapshot without runtime connections as all idle", async () => {
    const fetchSnapshot = vi.fn().mockResolvedValue(snapshot([server("wiki")]));
    const { result } = renderHook(() => useMcpServerChoices(fetchSnapshot));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.servers).toEqual([
      { name: "wiki", state: "idle", mappedEligibility: "eligible" },
    ]);
  });

  it("waits for the app-session pairing before the first read", async () => {
    let settle: ((paired: boolean) => void) | undefined;
    vi.mocked(codingAppSessionPairingSettled).mockReturnValue(
      new Promise<boolean>((resolve) => {
        settle = resolve;
      }),
    );
    const fetchSnapshot = vi.fn().mockResolvedValue(snapshot([server("wiki")]));
    const { result } = renderHook(() => useMcpServerChoices(fetchSnapshot));
    await Promise.resolve();
    expect(fetchSnapshot).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(true);
    await act(async () => {
      settle?.(true);
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.servers).toHaveLength(1));
    expect(fetchSnapshot).toHaveBeenCalledOnce();
  });

  it("reports a failed read as failed, not loading, with no servers", async () => {
    const fetchSnapshot = vi.fn().mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useMcpServerChoices(fetchSnapshot));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current).toMatchObject({ servers: [], loading: false, failed: true });
  });

  it("reports a failed pairing wait as failed without reading", async () => {
    vi.mocked(codingAppSessionPairingSettled).mockRejectedValue(new Error("aborted"));
    const fetchSnapshot = vi.fn();
    const { result } = renderHook(() => useMcpServerChoices(fetchSnapshot));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(fetchSnapshot).not.toHaveBeenCalled();
  });

  it("reload reads again and replaces the servers", async () => {
    const fetchSnapshot = vi
      .fn()
      .mockResolvedValueOnce(snapshot([server("wiki")]))
      .mockResolvedValueOnce(snapshot([server("wiki"), server("build")]));
    const { result } = renderHook(() => useMcpServerChoices(fetchSnapshot));
    await waitFor(() => expect(result.current.servers).toHaveLength(1));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.servers).toHaveLength(2));
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(result.current.failed).toBe(false);
  });

  it.each(["reload", "re-pair"] as const)(
    "revokes admission through a saved callback on mapped catalog %s",
    async (trigger) => {
      let finish!: (value: McpSettingsSnapshot) => void;
      const pending = new Promise<McpSettingsSnapshot>((resolve) => {
        finish = resolve;
      });
      const fetchSnapshot = vi
        .fn()
        .mockResolvedValueOnce(snapshot([server("wiki")]))
        .mockReturnValueOnce(pending);
      const { result } = renderHook(() => useMcpServerChoices(fetchSnapshot));
      await waitFor(() => expect(result.current.catalogStatus).toBe("confirmed"));
      const admit = result.current.admitMappedPick;
      expect(admit("wiki")).toBe(true);
      act(() => {
        if (trigger === "reload") {
          result.current.reload();
          expect(admit("wiki")).toBe(false);
        } else {
          notifyCodingAppSessionChanged();
        }
      });
      expect(admit("wiki")).toBe(false);
      expect(result.current.catalogStatus).toBe("checking");
      expect(result.current.servers[0]?.name).toBe("wiki");

      await act(async () => {
        finish(snapshot([server("build")]));
        await pending;
      });
      expect(result.current.catalogStatus).toBe("confirmed");
      expect(admit("wiki")).toBe(false);
      expect(admit("build")).toBe(true);
    },
  );

  it("keeps the last servers when a reload fails and then recovers on the next reload", async () => {
    const fetchSnapshot = vi
      .fn()
      .mockResolvedValueOnce(snapshot([server("wiki")]))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(snapshot([server("build")]));
    const { result, rerender } = renderHook(() => useMcpServerChoices(fetchSnapshot));
    await waitFor(() => expect(result.current.servers).toHaveLength(1));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.servers).toEqual([
      { name: "wiki", state: "idle", mappedEligibility: "eligible" },
    ]);
    expect(result.current.loading).toBe(false);
    act(() => result.current.reload());
    // A new read after a failure says that it runs; the failure it answers is no longer shown.
    expect(result.current.loading).toBe(true);
    expect(result.current.failed).toBe(false);
    await waitFor(() =>
      expect(result.current.servers).toEqual([
        { name: "build", state: "idle", mappedEligibility: "eligible" },
      ]),
    );
    expect(result.current.loading).toBe(false);
    expect(result.current.failed).toBe(false);
  });

  it("aborts the read of an unmounted hook and publishes nothing from it", async () => {
    let signal: AbortSignal | undefined;
    let finish: ((value: McpSettingsSnapshot) => void) | undefined;
    const fetchSnapshot = vi.fn(
      (abort: AbortSignal) =>
        new Promise<McpSettingsSnapshot>((resolve) => {
          signal = abort;
          finish = resolve;
        }),
    );
    const { result, unmount } = renderHook(() => useMcpServerChoices(fetchSnapshot));
    await waitFor(() => expect(fetchSnapshot).toHaveBeenCalledOnce());
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finish?.(snapshot([server("wiki")]));
      await Promise.resolve();
    });
    expect(result.current.servers).toEqual([]);
  });

  it("reads again after a navigation redemption restored the session", async () => {
    const fetchSnapshot = vi.fn().mockResolvedValue(snapshot([server("wiki")]));
    renderHook(() => useMcpServerChoices(fetchSnapshot));
    await waitFor(() => expect(fetchSnapshot).toHaveBeenCalledOnce());
    act(() => notifyCodingAppSessionChanged());
    await waitFor(() => expect(fetchSnapshot).toHaveBeenCalledTimes(2));
  });

  it("reads the central MCP settings route once by default and not on every render", async () => {
    // A fresh default fetcher on every render re-ran the effect and looped; the bound makes that
    // regression fail fast instead of spinning the runner.
    http.bffFetchJson.mockImplementation(() =>
      http.bffFetchJson.mock.calls.length > 5
        ? new Promise<never>(() => undefined)
        : Promise.resolve(snapshot([server("wiki")])),
    );
    const { result, rerender } = renderHook(() => useMcpServerChoices());
    await waitFor(() => expect(result.current.servers).toHaveLength(1));
    await act(async () => rerender());
    await act(async () => rerender());
    expect(result.current.servers).toHaveLength(1);
    expect(http.bffFetchJson).toHaveBeenCalledExactlyOnceWith(
      "/api/mcp/servers",
      { signal: expect.any(AbortSignal) },
      { validator: expect.any(Function) },
    );
    const { validator } = http.bffFetchJson.mock.calls[0]?.[2] as {
      validator: (path: string, value: unknown) => unknown;
    };
    const good = { servers: [{ name: "wiki" }], connections: [{ name: "wiki" }] };
    expect(validator("", good)).toBe(good);
    expect(() => validator("", { servers: [{}] })).toThrow("no valid servers");
    expect(() => validator("", { ...good, connections: [null] })).toThrow("no valid connections");
  });
});

// A production bundle may turn the default reader into a new function on every render. A reader's
// identity is no reason to read again: one mount reads once, and only `reload` reads again.
it("reads once when its reader is a new function on every render", async () => {
  // A reader-identity loop must fail at the call-count assertion, even if React would
  // otherwise keep starting fresh reads before the test regains control.
  const read = vi
    .fn<(_signal?: AbortSignal) => Promise<ReturnType<typeof snapshot>>>()
    .mockResolvedValueOnce(snapshot([server("alpha")]))
    .mockImplementation(() => new Promise<never>(() => undefined));
  const { result, rerender } = renderHook(() => useMcpServerChoices((signal) => read(signal)));
  await waitFor(() => {
    expect(result.current.servers).toHaveLength(1);
  });
  await act(async () => rerender());
  expect(result.current.loading).toBe(false);
  expect(read).toHaveBeenCalledOnce();
  read.mockResolvedValueOnce(snapshot([server("alpha")]));
  act(() => {
    result.current.reload();
  });
  await waitFor(() => {
    expect(read).toHaveBeenCalledTimes(2);
  });
});

it("refreshes a list that was read quietly, and drops what a superseded read answers late", async () => {
  const waiting: ((answer: Promise<McpSettingsSnapshot>) => void)[] = [];
  // This transport ignores its abort, so a superseded read still answers.
  const read = (): Promise<McpSettingsSnapshot> =>
    new Promise((resolve) => {
      waiting.push(resolve);
    });
  const settle = async (index: number, answer: Promise<McpSettingsSnapshot>): Promise<void> => {
    await act(async () => waiting[index]?.(answer));
  };
  const { result } = renderHook(() => useMcpServerChoices(read));
  await waitFor(() => expect(waiting).toHaveLength(1));
  await settle(0, Promise.resolve(snapshot([server("wiki")])));
  act(() => result.current.reload());
  await waitFor(() => expect(waiting).toHaveLength(2));
  expect(result.current).toMatchObject({ loading: false, catalogStatus: "checking" });
  act(() => result.current.reload());
  await waitFor(() => expect(waiting).toHaveLength(3));
  await settle(2, Promise.resolve(snapshot([server("build")])));
  await settle(1, Promise.reject(new Error("synthetic late failure")));
  expect(result.current).toMatchObject({ failed: false, catalogStatus: "confirmed" });
  expect(result.current.servers.map(({ name }) => name)).toEqual(["build"]);
});

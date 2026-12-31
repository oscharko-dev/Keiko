import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { CodingModelChoiceWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { ApiError, serverApiError } from "@/lib/api-shared-primitives";
import { fetchCodingModelChoice, saveCodingModelChoice } from "@/lib/api";
import { notifyCodingAppSessionActive } from "@/lib/coding-app-session-client";
import {
  CODING_MODEL_CHANNEL,
  CODING_MODEL_STORAGE_KEY,
  loadSavedCodingModel,
  rememberCodingModel,
  resetSavedCodingModelForTests,
  savedCodingModel,
  useSavedCodingModel,
} from "./codingModelPreference";

const reportClientDiagnostic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic,
}));

const server = vi.hoisted(() => ({
  choice: null as string | null,
  // As the real route answers when the stored choice is not configured: it cannot name the model.
  removed: false,
  readFails: false,
  writeFails: false,
  writes: [] as string[],
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  fetchCodingModelChoice: vi.fn(() =>
    server.readFails
      ? Promise.reject(new TypeError("offline"))
      : Promise.resolve(
          server.removed
            ? { modelId: null, removed: true, choiceId: `digest of ${server.choice ?? ""}` }
            : {
                modelId: server.choice,
                ...(server.choice === null ? {} : { choiceId: `digest of ${server.choice}` }),
              },
        ),
  ),
  saveCodingModelChoice: vi.fn((modelId: string) => {
    if (server.writeFails) return Promise.reject(new TypeError("offline"));
    server.writes.push(modelId);
    server.choice = modelId;
    return Promise.resolve();
  }),
}));

beforeEach(() => {
  resetSavedCodingModelForTests();
  Object.assign(server, {
    choice: null,
    removed: false,
    readFails: false,
    writeFails: false,
    writes: [],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  reportClientDiagnostic.mockClear();
  window.localStorage.removeItem(CODING_MODEL_STORAGE_KEY);
});

const listed = (correlationId: string): Parameters<typeof useSavedCodingModel>[0] => ({
  modelCatalogRead: { capabilities: [], source: "background", correlationId },
});

describe("coding model preference (#4849: kept by the server)", () => {
  it("offers the server's choice in a fresh browser", async () => {
    server.choice = "gemma-4-31b-it";
    await loadSavedCodingModel();

    expect(savedCodingModel()).toBe("gemma-4-31b-it");
  });

  it("saves an explicit pick on the server, so a restart or another browser finds it", async () => {
    await loadSavedCodingModel();
    rememberCodingModel("gemma-4-31b-it");
    await waitFor(() => {
      expect(server.writes).toEqual(["gemma-4-31b-it"]);
    });

    resetSavedCodingModelForTests();
    await loadSavedCodingModel();
    expect(savedCodingModel()).toBe("gemma-4-31b-it");
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBeNull();
  });

  it("keeps the saved choice when no model is chosen", async () => {
    await loadSavedCodingModel();
    rememberCodingModel("gemma-4-31b-it");
    rememberCodingModel(null);

    expect(savedCodingModel()).toBe("gemma-4-31b-it");
    expect(server.writes).toEqual(["gemma-4-31b-it"]);
  });

  it("hands a choice an older Keiko kept in this browser to the server once", async () => {
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "gemma-4-31b-it");
    await loadSavedCodingModel();

    expect(server.writes).toEqual(["gemma-4-31b-it"]);
    expect(savedCodingModel()).toBe("gemma-4-31b-it");
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBeNull();
  });

  it("lets a pick made while an older browser's choice is handed over win", async () => {
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "gemma-4-31b-it");
    let takeOver = (): void => undefined;
    // The hand-over is slow on its way: the server stores it only when the test lets it arrive.
    vi.mocked(saveCodingModelChoice).mockImplementationOnce(
      (modelId) =>
        new Promise((resolve) => {
          takeOver = (): void => {
            server.writes.push(modelId);
            server.choice = modelId;
            resolve();
          };
        }),
    );
    const loaded = loadSavedCodingModel();
    await waitFor(() => expect(saveCodingModelChoice).toHaveBeenCalledWith("gemma-4-31b-it"));

    rememberCodingModel("gpt-5.4");
    takeOver();
    await loaded;

    expect(savedCodingModel()).toBe("gpt-5.4");
    await waitFor(() => expect(server.writes).toEqual(["gemma-4-31b-it", "gpt-5.4"]));
    expect(server.choice).toBe("gpt-5.4");
  });

  it("saves a pick although the write before it failed", async () => {
    await loadSavedCodingModel();
    vi.mocked(saveCodingModelChoice).mockRejectedValueOnce(new TypeError("offline"));
    rememberCodingModel("gemma-4-31b-it");
    rememberCodingModel("gpt-5.4");
    await waitFor(() => expect(server.writes).toEqual(["gpt-5.4"]));
  });

  it("sends a pick although the write before it never got an answer", async () => {
    const { saveCodingModelChoice: realSave } =
      await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    // The server never answers; as in a browser, only the request's own signal ends the wait.
    const unanswered = vi.fn(
      (_path: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(deadline.signal.reason as Error));
        }),
    );
    vi.stubGlobal("fetch", unanswered);
    onTestFinished(() => void vi.unstubAllGlobals());
    await loadSavedCodingModel();
    vi.mocked(saveCodingModelChoice).mockImplementationOnce(realSave);
    rememberCodingModel("gemma-4-31b-it");
    rememberCodingModel("gpt-5.4");
    await waitFor(() => expect(unanswered).toHaveBeenCalledOnce());
    // The later pick waits its turn, so the two cannot arrive in the wrong order.
    expect(server.writes).toEqual([]);

    deadline.abort(new DOMException("timed out", "TimeoutError"));
    await waitFor(() => expect(server.writes).toEqual(["gpt-5.4"]));
    expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
    expect(savedCodingModel()).toBe("gpt-5.4");
  });

  it("prefers the server's choice over an older browser's and clears the browser copy", async () => {
    server.choice = "gpt-5.4";
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "gemma-4-31b-it");
    await loadSavedCodingModel();

    expect(savedCodingModel()).toBe("gpt-5.4");
    expect(server.writes).toEqual([]);
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBeNull();
  });

  it("stops migrating a browser choice the server no longer recognizes", async () => {
    const model = "old-model";
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, model);
    vi.mocked(saveCodingModelChoice).mockRejectedValueOnce(
      Object.assign(new ApiError("NOT_FOUND", "Das Modell ist nicht konfiguriert.", 404), {
        serverMessage: "The model is not configured.",
      }),
    );

    await loadSavedCodingModel();
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBeNull();
    expect(savedCodingModel()).toBeNull();
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench model preference migrate failed",
      expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
    );
    expect(JSON.stringify(reportClientDiagnostic.mock.calls)).not.toContain(model);

    resetSavedCodingModelForTests();
    await loadSavedCodingModel();
    expect(server.writes).toEqual([]);
    expect(savedCodingModel()).toBeNull();
  });

  it("preserves a newer browser choice when migration of the old one is refused", async () => {
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "old-model");
    vi.mocked(saveCodingModelChoice).mockImplementationOnce(async () => {
      window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "new-model");
      throw new ApiError("NOT_FOUND", "The model is not configured.", 404);
    });
    await loadSavedCodingModel();
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBe("new-model");
    expect(savedCodingModel()).toBeNull();
    await loadSavedCodingModel();
    expect(server.writes).toEqual(["new-model"]);
  });

  it.each([
    new ApiError("INTERNAL", "HTTP 404", 404),
    serverApiError("NOT_FOUND", "The requested resource was not found.", 404),
    serverApiError("NOT_FOUND", "The model is not configured.", 503),
  ])("keeps the browser choice after an inconclusive rejection %s", async (error) => {
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "old-model");
    vi.mocked(saveCodingModelChoice).mockRejectedValueOnce(error);
    await loadSavedCodingModel();
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBe("old-model");
    expect(savedCodingModel()).toBe("old-model");
  });

  it("keeps the browser copy as the choice when the server cannot take it yet, and hands it over later", async () => {
    server.writeFails = true;
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "gemma-4-31b-it");
    await loadSavedCodingModel();

    expect(savedCodingModel()).toBe("gemma-4-31b-it");
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBe("gemma-4-31b-it");

    server.writeFails = false;
    await loadSavedCodingModel();
    expect(server.writes).toEqual(["gemma-4-31b-it"]);
    expect(savedCodingModel()).toBe("gemma-4-31b-it");
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBeNull();
  });

  describe("when the chosen model is not configured", () => {
    beforeEach(() => {
      Object.assign(server, { choice: "gemma-4-31b-it", removed: true });
    });

    it("says so, and hands no older browser copy over", async () => {
      window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "old-model");
      const { result } = renderHook(() => useSavedCodingModel());
      await waitFor(() => {
        expect(result.current).toMatchObject({
          loaded: true,
          known: true,
          modelId: null,
          removed: true,
        });
      });
      expect(server.writes).toEqual([]);
      expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBeNull();
    });

    it("names it once the next model list has it again", async () => {
      const { result, rerender } = renderHook(useSavedCodingModel, {
        initialProps: listed("1"),
      });
      await waitFor(() => {
        expect(result.current.removed).toBe(true);
      });
      server.removed = false;
      rerender(listed("2"));
      await waitFor(() => {
        expect(result.current).toEqual({
          loaded: true,
          known: true,
          modelId: "gemma-4-31b-it",
          returned: true,
        });
      });
    });

    it("does not take a pick made in another browser for its return", async () => {
      await loadSavedCodingModel();
      Object.assign(server, { choice: "gpt-5.4", removed: false });
      const { result } = renderHook(() => useSavedCodingModel());
      await waitFor(() => {
        expect(result.current).toEqual({ loaded: true, known: true, modelId: "gpt-5.4" });
      });
    });

    it("lets a pick stand, whatever a read that began before it answers", async () => {
      await loadSavedCodingModel();
      const reading = loadSavedCodingModel();
      rememberCodingModel("gpt-5.4");
      await reading;
      expect(savedCodingModel()).toBe("gpt-5.4");
    });
  });

  it("hands nothing over while the server is unreachable: it may hold a newer choice", async () => {
    server.readFails = true;
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "gemma-4-31b-it");
    await loadSavedCodingModel();

    expect(server.writes).toEqual([]);
    expect(savedCodingModel()).toBeNull();
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBe("gemma-4-31b-it");
  });

  it("keeps a pick made while the first read was on its way and then failed", async () => {
    server.readFails = true;
    const loading = loadSavedCodingModel();
    rememberCodingModel("gemma-4-31b-it");
    await loading;

    expect(savedCodingModel()).toBe("gemma-4-31b-it");
  });

  it("never lets an older browser copy overwrite a pick made before the server answered", async () => {
    server.choice = "gpt-5.4";
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "old-model");
    const loading = loadSavedCodingModel();
    rememberCodingModel("gemma-4-31b-it");
    await loading;

    await waitFor(() => {
      expect(server.writes).toEqual(["gemma-4-31b-it"]);
    });
    expect(savedCodingModel()).toBe("gemma-4-31b-it");
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBeNull();
  });

  it.each([
    ["an empty identifier", ""],
    ["padded text", " gemma "],
    ["a control character", "gemma\u0007"],
    ["an oversized identifier", "m".repeat(CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS + 1)],
  ])("ignores %s from the server or storage and never saves one", async (_label, value) => {
    server.choice = value;
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, value);
    await loadSavedCodingModel();
    expect(savedCodingModel()).toBeNull();

    rememberCodingModel(value);
    expect(server.writes).toEqual([]);
  });

  it("reports an unreachable server with closed, body-free evidence and elects no stale choice", async () => {
    server.readFails = true;
    server.writeFails = true;
    await loadSavedCodingModel();
    rememberCodingModel("gemma-4-31b-it");

    await waitFor(() => {
      expect(reportClientDiagnostic).toHaveBeenCalledTimes(2);
    });
    expect(reportClientDiagnostic).toHaveBeenNthCalledWith(
      1,
      "[keiko] coding workbench model preference read failed",
      expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
    );
    expect(reportClientDiagnostic).toHaveBeenNthCalledWith(
      2,
      "[keiko] coding workbench model preference write failed",
      expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
    );
    expect(JSON.stringify(reportClientDiagnostic.mock.calls)).not.toContain("gemma-4-31b-it");
  });

  it("tells React when the server answered, and a pick made meanwhile wins", async () => {
    server.choice = "gpt-5.4";
    const { result } = renderHook(() => useSavedCodingModel());
    expect(result.current.loaded).toBe(false);
    act(() => {
      rememberCodingModel("gemma-4-31b-it");
    });
    await act(async () => {
      await loadSavedCodingModel();
    });
    expect(result.current).toEqual({ loaded: true, known: true, modelId: "gemma-4-31b-it" });
  });

  describe("after a failed read", () => {
    it.each([
      {
        trigger: "the person returns",
        listId: "1",
        act: (): void => void window.dispatchEvent(new Event("focus")),
      },
      { trigger: "the session is live again", listId: "1", act: notifyCodingAppSessionActive },
      { trigger: "the next model list arrives", listId: "2", act: (): void => undefined },
    ])("knows no choice, and reads it again once $trigger", async ({ listId, act: happens }) => {
      Object.assign(server, { choice: "gemma-4-31b-it", readFails: true });
      const { result, rerender } = renderHook(useSavedCodingModel, { initialProps: listed("1") });
      await waitFor(() => {
        expect(result.current).toEqual({ loaded: true, known: false, modelId: null });
      });
      server.readFails = false;
      act(() => {
        happens();
      });
      rerender(listed(listId));
      await waitFor(() => {
        expect(result.current).toEqual({ loaded: true, known: true, modelId: "gemma-4-31b-it" });
      });
    });

    it("never reads an answered choice again", async () => {
      const { result, rerender } = renderHook(useSavedCodingModel, { initialProps: listed("1") });
      await waitFor(() => {
        expect(result.current.known).toBe(true);
      });
      const reads = vi.mocked(fetchCodingModelChoice).mock.calls.length;
      act(() => {
        window.dispatchEvent(new Event("focus"));
        notifyCodingAppSessionActive();
      });
      rerender(listed("2"));
      expect(vi.mocked(fetchCodingModelChoice).mock.calls).toHaveLength(reads);
    });
  });

  describe("with another tab open (FU-1218-38.3)", () => {
    // The other tab, as the browser sees it: a channel of the same name in the same origin.
    function otherTab(): { readonly channel: BroadcastChannel; readonly received: unknown[] } {
      const channel = new BroadcastChannel(CODING_MODEL_CHANNEL);
      const received: unknown[] = [];
      channel.onmessage = (event: MessageEvent<unknown>): void => {
        received.push(event.data);
      };
      onTestFinished(() => {
        channel.close();
      });
      return { channel, received };
    }

    it("follows a pick made there without a reload", async () => {
      server.choice = "gpt-5.4";
      const { result } = renderHook(() => useSavedCodingModel());
      await waitFor(() => {
        expect(result.current.modelId).toBe("gpt-5.4");
      });
      server.choice = "gemma-4-31b-it";
      otherTab().channel.postMessage("changed");
      await waitFor(() => {
        expect(result.current.modelId).toBe("gemma-4-31b-it");
      });
    });

    it("keeps the newer answer when an older read arrives after it", async () => {
      await loadSavedCodingModel();
      let answerOlder: (answer: CodingModelChoiceWire) => void = () => undefined;
      const older = new Promise<CodingModelChoiceWire>((resolve) => {
        answerOlder = resolve;
      });
      vi.mocked(fetchCodingModelChoice).mockReturnValueOnce(older);
      const { channel } = otherTab();
      server.choice = "gemma-4-31b-it";
      channel.postMessage("changed");
      channel.postMessage("changed");
      await waitFor(() => {
        expect(savedCodingModel()).toBe("gemma-4-31b-it");
      });
      answerOlder({ modelId: "gpt-5.4" });
      await older;
      await Promise.resolve();
      expect(savedCodingModel()).toBe("gemma-4-31b-it");
    });

    it("tells it about a saved pick without naming the model, and nothing about a failed one", async () => {
      const tab = otherTab();
      await loadSavedCodingModel();
      server.writeFails = true;
      rememberCodingModel("gpt-5.4");
      await waitFor(() => {
        expect(reportClientDiagnostic).toHaveBeenCalledOnce();
      });
      server.writeFails = false;
      rememberCodingModel("gemma-4-31b-it");
      await waitFor(() => {
        expect(tab.received).toEqual(["changed"]);
      });
    });

    it("reads again only after its own pick reached the server, so that pick is not undone", async () => {
      server.choice = "gpt-5.4";
      await loadSavedCodingModel();
      let finishWrite: () => void = () => undefined;
      const written = new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      vi.mocked(saveCodingModelChoice).mockImplementationOnce(async (modelId) => {
        await written;
        server.choice = modelId;
      });
      const reads = vi.mocked(fetchCodingModelChoice).mock.calls.length;
      rememberCodingModel("gemma-4-31b-it");
      const tab = otherTab();
      const relay = otherTab();
      tab.channel.postMessage("changed");
      await waitFor(() => {
        expect(relay.received).toEqual(["changed"]);
      });
      expect(vi.mocked(fetchCodingModelChoice).mock.calls).toHaveLength(reads);
      expect(savedCodingModel()).toBe("gemma-4-31b-it");
      finishWrite();
      await waitFor(() => {
        expect(vi.mocked(fetchCodingModelChoice).mock.calls).toHaveLength(reads + 1);
      });
      expect(savedCodingModel()).toBe("gemma-4-31b-it");
    });

    it("keeps its choice when the read after a foreign pick fails or names no model", async () => {
      server.choice = "gpt-5.4";
      await loadSavedCodingModel();
      server.readFails = true;
      const tab = otherTab();
      tab.channel.postMessage("changed");
      await waitFor(() => {
        expect(reportClientDiagnostic).toHaveBeenCalledOnce();
      });
      expect(savedCodingModel()).toBe("gpt-5.4");
    });
  });
});

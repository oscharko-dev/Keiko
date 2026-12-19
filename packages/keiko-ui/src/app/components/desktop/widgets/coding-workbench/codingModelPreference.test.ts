import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  CODING_MODEL_STORAGE_KEY,
  loadSavedCodingModel,
  offeredSavedCodingModel,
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
  readFails: false,
  writeFails: false,
  writes: [] as string[],
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  fetchCodingModelChoice: vi.fn(() =>
    server.readFails ? Promise.reject(new TypeError("offline")) : Promise.resolve(server.choice),
  ),
  saveCodingModelChoice: vi.fn((modelId: string) => {
    if (server.writeFails) return Promise.reject(new TypeError("offline"));
    server.writes.push(modelId);
    server.choice = modelId;
    return Promise.resolve();
  }),
}));

function model(id: string): ModelCapability {
  return { id } as ModelCapability;
}

beforeEach(() => {
  resetSavedCodingModelForTests();
  Object.assign(server, { choice: null, readFails: false, writeFails: false, writes: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  reportClientDiagnostic.mockClear();
  window.localStorage.removeItem(CODING_MODEL_STORAGE_KEY);
});

describe("coding model preference (#4849: kept by the server)", () => {
  it("offers the server's choice in a fresh browser, only while the gateway offers it", async () => {
    server.choice = "gemma-4-31b-it";
    await loadSavedCodingModel();

    expect(savedCodingModel()).toBe("gemma-4-31b-it");
    expect(offeredSavedCodingModel([model("gpt-5.4"), model("gemma-4-31b-it")])?.id).toBe(
      "gemma-4-31b-it",
    );
    expect(offeredSavedCodingModel([model("gpt-5.4")])).toBeUndefined();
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

  it("prefers the server's choice over an older browser's and clears the browser copy", async () => {
    server.choice = "gpt-5.4";
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "gemma-4-31b-it");
    await loadSavedCodingModel();

    expect(savedCodingModel()).toBe("gpt-5.4");
    expect(server.writes).toEqual([]);
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBeNull();
  });

  it("keeps the browser copy when the server cannot take it yet", async () => {
    server.writeFails = true;
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "gemma-4-31b-it");
    await loadSavedCodingModel();

    expect(savedCodingModel()).toBeNull();
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBe("gemma-4-31b-it");
  });

  it("hands nothing over while the server is unreachable: it may hold a newer choice", async () => {
    server.readFails = true;
    window.localStorage.setItem(CODING_MODEL_STORAGE_KEY, "gemma-4-31b-it");
    await loadSavedCodingModel();

    expect(server.writes).toEqual([]);
    expect(savedCodingModel()).toBeNull();
    expect(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY)).toBe("gemma-4-31b-it");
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
    expect(result.current).toEqual({ loaded: true, modelId: "gemma-4-31b-it" });
  });
});

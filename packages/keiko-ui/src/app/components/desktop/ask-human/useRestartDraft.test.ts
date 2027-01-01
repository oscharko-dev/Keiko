import { ApiError } from "@/lib/api";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { savedCardAction } from "./api";
import { useRestartDraft, type DraftDestination } from "./useRestartDraft";

vi.mock("./api", () => ({ savedCardAction: vi.fn() }));
const decision = {
  runId: "turn",
  requestId: "req",
  state: "sent",
  restart: "saved",
  kind: "needs_source",
  question: "Which\nedition?",
  why: "To confirm compatibility.",
} as const;
const answer = "The eighth.\nAs of March.";
const endpoint = vi.mocked(savedCardAction);

function fixture(): {
  readonly result: { readonly current: ReturnType<typeof useRestartDraft> };
  readonly write: ReturnType<typeof vi.fn>;
  readonly focus: ReturnType<typeof vi.fn>;
  readonly source: { readonly editor: DraftDestination; readonly scopeId: string };
  readonly unmount: () => void;
  readonly rerender: (args: { editor: DraftDestination; scopeId: string }) => void;
} {
  sessionStorage.clear();
  endpoint.mockReset().mockResolvedValue(answer);
  const write = vi.fn();
  const focus = vi.fn();
  const editor: DraftDestination = { empty: () => true, write, focus };
  const source = { editor, scopeId: "window" };
  const result = renderHook(({ editor, scopeId }) => useRestartDraft("chat", scopeId, editor), {
    initialProps: source,
  });
  act(() => result.result.current.observe(decision));
  return { ...result, write, focus, source };
}
it("creates plain editable text only on a click and marks a saved receipt only on submission", async () => {
  const { result, write } = fixture();
  expect(endpoint).not.toHaveBeenCalled();
  await act(async () => {
    await result.current.choice?.prepare();
  });
  expect(write.mock.calls).toEqual([["Which edition?\n" + answer]]);
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft"]);
  expect(result.current.choice).toBeUndefined();
  await act(async () => {
    result.current.sent();
  });
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft", "sent"]);
});
it("never touches a nonempty composer or a different window", async () => {
  const { result, source, write, rerender } = fixture();
  rerender({ ...source, editor: { ...source.editor, empty: () => false } });
  await act(async () => {
    await result.current.choice?.prepare();
  });
  expect(endpoint).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  rerender(source);
  let finish = (text: string): void => {
    throw new Error(text);
  };
  endpoint.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await act(async () => {
    void result.current.choice?.prepare();
  });
  rerender({ ...source, scopeId: "another-chat" });
  await act(async () => {
    finish(answer);
  });
  expect(write).not.toHaveBeenCalled();
  expect(endpoint).toHaveBeenCalledTimes(1);
});

it("preserves an edit made while the answer is being read and never consumes the offer", async () => {
  const { result, rerender, source, write } = fixture();
  let finish = (value: string): void => {
    throw new Error(value);
  };
  endpoint.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  let settled: Promise<void> | undefined;
  await act(async () => {
    settled = result.current.choice?.prepare();
  });
  rerender({ ...source, editor: { ...source.editor, empty: () => false } });
  await act(async () => {
    finish(answer);
    await settled;
  });
  expect(write).not.toHaveBeenCalled();
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read"]);
  expect(result.current.choice).toBeDefined();
});
it("refuses a concurrent claim and retains the original response as text", async () => {
  const { result, write } = fixture();
  endpoint.mockResolvedValueOnce(answer).mockRejectedValueOnce(new Error("Already taken."));
  await act(async () => {
    await result.current.choice?.prepare();
  });
  expect(write).not.toHaveBeenCalled();
  expect(result.current.note).toBe("unavailable");
  expect(result.current.source?.card.restart).toBe("saved");
});

it("does not claim that a different window sent the person's draft", async () => {
  const { result } = fixture();
  act(() => result.current.observe({ ...decision, restart: "draft" }));
  await act(async () => {
    result.current.sent();
  });
  expect(endpoint).not.toHaveBeenCalled();
});

it("keeps the offer when another edit wins while the receipt is being written", async () => {
  const { result, rerender, source, write } = fixture();
  let done: (value: string) => void = (): void => {
    throw new Error("Missing resolver.");
  };
  const gate = {
    promise: new Promise<string>((resolve) => {
      done = resolve;
    }),
    resolve: (text: string): void => done(text),
  };
  endpoint.mockResolvedValueOnce(answer).mockReturnValueOnce(gate.promise);
  let prepared: Promise<void> | undefined;
  await act(async () => {
    prepared = result.current.choice?.prepare();
  });
  expect(endpoint).toHaveBeenCalledTimes(2);
  rerender({ ...source, editor: { ...source.editor, empty: () => false } });
  await act(async () => {
    gate.resolve("");
    await prepared;
  });
  expect(write).not.toHaveBeenCalled();
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft", "release"]);
  expect(result.current.choice).toBeDefined();
});

it("keeps ownership across a shared browser with two Workbench draft keys", async () => {
  const editor: DraftDestination = {
    token: "local-a",
    empty: () => true,
    write: vi.fn(),
    focus: vi.fn(),
  };
  endpoint.mockReset().mockResolvedValue(answer);
  const { result } = renderHook(() =>
    useRestartDraft("workbench", "workbench-conversation-7", editor),
  );
  act(() => result.current.observe(decision));
  await act(async () => {
    await result.current.choice?.prepare();
  });
  const peer = renderHook(() =>
    useRestartDraft("workbench", "workbench-conversation-7", { ...editor, token: "local-b" }),
  );
  act(() => peer.result.current.observe({ ...decision, restart: "draft" }));
  await act(async () => {
    peer.result.current.clear();
    peer.result.current.sent();
  });
  expect(endpoint).toHaveBeenCalledTimes(2);
  await act(async () => {
    result.current.sent();
  });
  expect(result.current.source?.card.restart).toBe("sent");
});
it("does not release an admitted answer when the next draft is cleared during streaming", async () => {
  const { result } = fixture();
  await act(async () => {
    await result.current.choice?.prepare();
  });
  const settle = result.current.submitting();
  await act(async () => {
    result.current.clear();
  });
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft"]);
  await act(async () => {
    settle?.sent();
  });
  expect(result.current.source?.card.restart).toEqual("sent");
});
it.each(["sent", "release"] as const)(
  "shares one pending %s acknowledgement across card remounts and reconnection",
  async (step) => {
    const { result, source } = fixture();
    await act(async () => {
      await result.current.choice?.prepare();
    });
    let finish!: (value: string) => void;
    endpoint.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const peer = renderHook(() => useRestartDraft("chat", source.scopeId, source.editor));
    await act(async () => {
      result.current[step === "sent" ? "sent" : "clear"]();
      peer.result.current.observe({ ...decision, restart: "draft" });
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    const steps = endpoint.mock.calls.map(([, action]) => action);
    const editions = endpoint.mock.calls.slice(1).map(([, , edition]) => edition);
    await act(async () => {
      finish("");
    });
    expect(steps).toEqual(["read", "draft", step]);
    expect(editions).toEqual([expect.any(String), editions[0]]);
    const expected = step === "sent" ? "sent" : "saved";
    expect(result.current.source?.card.restart).toBe(expected);
    expect(peer.result.current.source?.card.restart).toBe(expected);
    expect(sessionStorage).toHaveLength(0);
  },
);

it.each(["draft", "release"] as const)(
  "keeps a peer from releasing a live preparation while %s is pending",
  async (pending) => {
    const { result, source, write } = fixture();
    const storage = Object.getPrototypeOf(sessionStorage) as Storage;
    const set = storage.setItem;
    const denied = vi.spyOn(storage, "setItem");
    if (pending === "release") {
      denied
        .mockImplementationOnce((key, value) => set.call(sessionStorage, key, value))
        .mockImplementation(() => {
          throw new Error("storage denied");
        });
    }
    let resolveReply!: (value: string) => void;
    const reply = new Promise<string>((resolve) => {
      resolveReply = resolve;
    });
    let signalStart!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStart = resolve;
    });
    endpoint.mockImplementation(async (_card, step) => {
      if (step !== pending) return answer;
      signalStart();
      return reply;
    });
    const peer = renderHook(() => useRestartDraft("chat", source.scopeId, source.editor));
    try {
      let claim: Promise<void> | undefined;
      await act(async () => {
        claim = result.current.choice?.prepare();
        await started;
        peer.result.current.observe({ ...decision, restart: "draft" });
      });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await act(async () => {
        resolveReply("");
        await claim;
      });
      const steps = endpoint.mock.calls.map(([, step]) => step);
      if (pending === "release") {
        expect(steps).toEqual(["read", "draft", "release"]);
        expect(write).not.toHaveBeenCalled();
        expect(sessionStorage).toHaveLength(0);
        expect(peer.result.current.source?.card.restart).toBe("saved");
        expect(peer.result.current.choice).toBeDefined();
      } else {
        expect(steps).toEqual(["read", "draft"]);
        expect(write).toHaveBeenCalledExactlyOnceWith("Which edition?\n" + answer);
        expect(sessionStorage.getItem(sessionStorage.key(0) ?? "")).toMatch(/^editing:/u);
      }
    } finally {
      denied.mockRestore();
    }
  },
);

it.each(["admitted", "reply lost", "release lost"] as const)(
  "reconciles an editor remounted during admission (%s)",
  async (delivery) => {
    const { result, source, write, unmount } = fixture();
    let finish!: (value: string) => void;
    let interrupt!: (reason: Error) => void;
    const response = new Promise<string>((resolve, reject) => {
      finish = resolve;
      interrupt = reject;
    });
    endpoint.mockResolvedValueOnce(answer).mockReturnValueOnce(response);
    if (delivery === "release lost")
      endpoint.mockRejectedValueOnce(new Error("release interrupted"));
    let preparation: Promise<void> | undefined;
    await act(async () => {
      preparation = result.current.choice?.prepare();
    });
    expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft"]);
    unmount();
    const replacement = renderHook(() => useRestartDraft("chat", source.scopeId, source.editor));
    await act(async () => {
      replacement.result.current.observe({ ...decision, restart: "draft" });
    });
    await act(async () => {
      if (delivery === "reply lost") interrupt(new Error("registration interrupted"));
      else finish("");
      await preparation;
    });
    expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft", "release"]);
    expect(write).not.toHaveBeenCalled();
    if (delivery === "release lost") {
      expect(replacement.result.current.source?.card.restart).toBe("draft");
      expect(sessionStorage.getItem(sessionStorage.key(0) ?? "")).toMatch(/^release:/u);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(endpoint.mock.calls.map(([, step]) => step)).toEqual([
        "read",
        "draft",
        "release",
        "release",
      ]);
    }
    expect(replacement.result.current.source?.card.restart).toBe("saved");
    expect(replacement.result.current.choice).toBeDefined();
    expect(sessionStorage).toHaveLength(0);
  },
);

it("only retries a lost composer receipt and reloads the same window binding", async () => {
  const { result, rerender, source } = fixture();
  rerender({ ...source, editor: { ...source.editor, token: "private-a" } });
  await act(async () => {
    await result.current.choice?.prepare();
  });
  const peer = renderHook(() =>
    useRestartDraft("chat", "window", { ...source.editor, token: "private-b" }),
  );
  act(() => peer.result.current.observe({ ...decision, restart: "draft" }));
  await act(async () => {
    peer.result.current.sent();
    peer.result.current.clear();
  });
  expect(endpoint).toHaveBeenCalledTimes(2);
  endpoint.mockRejectedValueOnce(new Error("lost receipt"));
  await act(async () => {
    result.current.sent();
  });
  expect(result.current.note).toBe("unavailable");
  const restored = renderHook(() =>
    useRestartDraft("chat", "window", { ...source.editor, token: "private-a" }),
  );
  await act(async () => {
    restored.result.current.observe({ ...decision, restart: "draft" });
  });
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft", "sent", "sent"]);
});

it("keeps disclosing an answer when the browser refuses draft ownership metadata", async () => {
  const { result, write } = fixture();
  const unavailable = vi
    .spyOn(Object.getPrototypeOf(sessionStorage) as Storage, "setItem")
    .mockImplementation(() => {
      throw new Error("storage denied");
    });
  try {
    await act(async () => {
      await result.current.choice?.prepare();
    });
    expect(write).not.toHaveBeenCalled();
    expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read"]);
    expect(sessionStorage).toHaveLength(0);
    expect(result.current.choice).toBeDefined();
  } finally {
    unavailable.mockRestore();
  }
});

it("keeps disclosing an answer when storage fails after registration", async () => {
  const { result, write } = fixture();
  const storage = Object.getPrototypeOf(sessionStorage) as Storage;
  const writeStage = storage.setItem;
  const unavailable = vi
    .spyOn(Object.getPrototypeOf(sessionStorage) as Storage, "setItem")
    .mockImplementationOnce((key, value) => writeStage.call(sessionStorage, key, value))
    .mockImplementation(() => {
      throw new Error("storage denied");
    });
  try {
    await act(async () => {
      await result.current.choice?.prepare();
    });
    expect(write).not.toHaveBeenCalled();
    expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft", "release"]);
    expect(result.current.choice).toBeDefined();
  } finally {
    unavailable.mockRestore();
  }
});

it("can edit a refused send and submit the same offered draft later", async () => {
  const { result } = fixture();
  await act(async () => {
    await result.current.choice?.prepare();
  });
  await act(async () => {
    result.current.submitting()?.rejected();
  });
  expect(result.current.source?.card.restart).toBe("draft");
  await act(async () => {
    result.current.submitting()?.sent();
  });
  expect(result.current.source?.card.restart).toBe("sent");
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft", "sent"]);
});

it("reconciles an accepted preparation whose response was lost without restoring or sending a message", async () => {
  const { result, write, source } = fixture();
  let received: string | undefined;
  endpoint.mockResolvedValueOnce(answer).mockImplementationOnce(async (_card, step, edition) => {
    expect(step).toBe("draft");
    expect(edition).toBeDefined();
    expect(sessionStorage.getItem(sessionStorage.key(0) ?? "")).toContain(edition);
    received = edition;
    throw new Error("reply lost after draft registration");
  });
  await act(async () => {
    await result.current.choice?.prepare();
  });
  expect(write).not.toHaveBeenCalled();
  expect(result.current.note).toBe("unavailable");
  const after = renderHook(() => useRestartDraft("chat", "window", source.editor));
  await act(async () => {
    after.result.current.observe({ ...decision, restart: "draft" });
  });
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft", "release"]);
  expect(endpoint.mock.calls.at(-1)?.[2]).toBe(received);
  expect(after.result.current.source?.card.restart).toBe("saved");
  expect(write).not.toHaveBeenCalled();
});

it("retains the first pending generation if the person clicks again before reload", async () => {
  const { result, write, source } = fixture();
  endpoint.mockResolvedValueOnce(answer).mockRejectedValueOnce(new Error("draft reply lost"));
  await act(async () => {
    await result.current.choice?.prepare();
  });
  const initial = endpoint.mock.calls[1]?.[2];
  expect(initial).toBeDefined();
  endpoint.mockRejectedValueOnce(new Error("still offline"));
  await act(async () => {
    await result.current.choice?.prepare();
  });
  const after = renderHook(() => useRestartDraft("chat", "window", source.editor));
  await act(async () => after.result.current.observe({ ...decision, restart: "draft" }));
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual([
    "read",
    "draft",
    "release",
    "release",
  ]);
  expect(endpoint.mock.calls.slice(1).every(([, , edition]) => edition === initial)).toBe(true);
  expect(write).not.toHaveBeenCalled();
});

it.each(["getItem", "setItem", "editor"] as const)(
  "records a body-free diagnostic when %s prevents preparation",
  async (step) => {
    const { result, write } = fixture();
    const writer = vi.fn();
    const blocked = (): never => {
      throw new Error(answer);
    };
    setClientDiagnosticWriter(writer);
    try {
      if (step === "editor") write.mockImplementationOnce(blocked);
      else
        vi.spyOn(Object.getPrototypeOf(sessionStorage) as Storage, step).mockImplementationOnce(
          blocked,
        );
      await act(async () => {
        await result.current.choice?.prepare();
      });
      expect(writer).toHaveBeenCalledWith(
        expect.stringContaining(
          { getItem: "draft read", setItem: "draft store", editor: "draft prepare" }[step],
        ),
        expect.objectContaining({ kind: "other", correlationId: expect.any(String) }),
      );
      expect(JSON.stringify(writer.mock.calls)).not.toContain(answer);
      expect(writer).toHaveBeenCalledTimes(1);
      if (step === "getItem") {
        expect(write).not.toHaveBeenCalled();
        expect(endpoint).not.toHaveBeenCalled();
      }
      expect(result.current.note).toBe("unavailable");
    } finally {
      vi.restoreAllMocks();
      resetClientDiagnosticWriter();
    }
  },
);

it("unlocks just this preparation after the editor rejects insertion before writing", async () => {
  const { result, write } = fixture();
  write.mockImplementationOnce(() => {
    throw new Error("Synthetic editor refusal");
  });
  await act(async () => {
    await result.current.choice?.prepare();
  });
  expect(endpoint.mock.calls.map(([, step]) => step)).toEqual(["read", "draft", "release"]);
  expect(endpoint.mock.calls[2]?.[2]).toBe(endpoint.mock.calls[1]?.[2]);
  await act(async () => {
    await result.current.choice?.prepare();
  });
  expect(result.current.note).toBe("ready");
  expect(write).toHaveBeenCalledTimes(2);
});

it("refuses a read denied while the answer is being fetched", async () => {
  const { result, write } = fixture();
  const writer = vi.fn();
  setClientDiagnosticWriter(writer);
  try {
    endpoint.mockImplementationOnce(async () => {
      vi.spyOn(Object.getPrototypeOf(sessionStorage) as Storage, "getItem").mockImplementationOnce(
        () => {
          throw new Error(answer);
        },
      );
      return answer;
    });
    await act(async () => {
      await result.current.choice?.prepare();
    });
    expect(writer).toHaveBeenCalledTimes(1);
    expect(endpoint).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    resetClientDiagnosticWriter();
  }
});

it("records one body-free failure for the original draft admission and keeps its receipt recoverable", async () => {
  const { result, write } = fixture();
  const writer = vi.fn();
  const error = new ApiError("UNAVAILABLE", answer, 503);
  error.correlationId = crypto.randomUUID();
  endpoint.mockResolvedValueOnce(answer).mockRejectedValueOnce(error);
  setClientDiagnosticWriter(writer);
  try {
    await act(async () => {
      await result.current.choice?.prepare();
    });
    expect(writer).toHaveBeenCalledExactlyOnceWith("Ask Human draft admission failed.", {
      kind: "other",
      errorKind: "unavailable",
      correlationId: error.correlationId,
    });
    expect(JSON.stringify(writer.mock.calls)).not.toContain(answer);
    expect(write).not.toHaveBeenCalled();
    expect(result.current.note).toBe("unavailable");
    expect(sessionStorage.getItem(sessionStorage.key(0) ?? "")).toMatch(/^starting:/u);
  } finally {
    resetClientDiagnosticWriter();
  }
});

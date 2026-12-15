import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createGeneratedOpenCodeNativePolicyPlugin } from "./opencodeNativePolicyPlugin.js";
import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import { facadeFetchSource } from "./opencodePluginFacadeFetch.js";

type FacadeFetch = (
  endpoint: string,
  init: {
    readonly signal?: AbortSignal;
    readonly timeout?: boolean;
    readonly headers?: Readonly<Record<string, string>>;
  },
  assertOpen?: () => void,
) => Promise<Response>;

function facadeFetch(
  fetch: (endpoint: string, init: RequestInit) => Promise<Response>,
): FacadeFetch {
  const value: unknown = new Script(
    `${facadeFetchSource().join("\n")}\nfacadeFetch;`,
  ).runInNewContext({ fetch, setTimeout, clearTimeout, Number, Math, Promise });
  if (typeof value !== "function") throw new TypeError("facadeFetch missing");
  return value as FacadeFetch;
}

// #4698 lab audit: a busy answer never reaches the model or a policy as a refusal; every plugin
// client waits its Retry-After and asks again, bounded only by its own signal.
describe("the generated plugins' shared facade reader", () => {
  it("waits a busy answer's Retry-After and asks again, handing back the next answer", async () => {
    vi.useFakeTimers();
    try {
      const answers = [
        new Response(null, { status: 429, headers: { "retry-after": "2" } }),
        new Response('{"effect":"allow"}', { status: 200 }),
      ];
      const fetch = vi.fn(() => Promise.resolve(answers.shift() ?? new Response(null)));
      const pending = facadeFetch(fetch)("http://127.0.0.1:9/facade", {});
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      const answer = await pending;
      expect(answer.status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // #4698 review: a retry is the same call. It carries the generation the busy answer handed it, so
  // the server ends a replaced task's retry like its first attempt, and it is sent only while the
  // invocation is still open.
  it("carries the busy answer's generation into its retry, keeping the caller's headers", async () => {
    vi.useFakeTimers();
    try {
      const answers = [
        new Response(null, {
          status: 429,
          headers: { "retry-after": "1", "x-keiko-call-generation": "7" },
        }),
        new Response(null, { status: 429, headers: { "retry-after": "1" } }),
        new Response("{}", { status: 200 }),
      ];
      const fetch = vi.fn((_endpoint: string, _init: RequestInit) =>
        Promise.resolve(answers.shift() ?? new Response(null)),
      );
      const pending = facadeFetch(fetch)("http://127.0.0.1:9/facade", {
        timeout: false,
        headers: { Authorization: "Bearer capability" },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await pending).status).toBe(200);
      // Every attempt keeps the caller's own options, Bun's `timeout: false` included.
      expect(
        fetch.mock.calls.every(([, init]) => (init as { timeout?: unknown }).timeout === false),
      ).toBe(true);
      const sent = fetch.mock.calls.map(([, init]) => init.headers);
      expect(sent).toEqual([
        { Authorization: "Bearer capability" },
        { Authorization: "Bearer capability", "x-keiko-call-generation": "7" },
        { Authorization: "Bearer capability", "x-keiko-call-generation": "7" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no retry once its invocation closed", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(() =>
        Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "1" } })),
      );
      let open = true;
      const pending = facadeFetch(fetch)("http://127.0.0.1:9/facade", {}, () => {
        if (!open) throw new Error("keiko-tool-unavailable");
      });
      const settled = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      open = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await settled).toMatchObject({ message: "keiko-tool-unavailable" });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands every other answer back at once, a paused run's interruption included", async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 410 })));
    await expect(facadeFetch(fetch)("http://127.0.0.1:9/facade", {})).resolves.toMatchObject({
      status: 410,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("stops waiting when the caller's own signal ends", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "30" } })),
    );
    const pending = facadeFetch(fetch)("http://127.0.0.1:9/facade", { signal: controller.signal });
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledOnce();
    });
    controller.abort(new Error("caller-left"));
    await expect(pending).rejects.toThrow("caller-left");
  });

  it("is the one reader of every generated client that asks the tool facade", () => {
    const sources = [
      createGeneratedOpenCodeNativePolicyPlugin(),
      ...Object.values(createGeneratedOpenCodeV2Plugins("native")),
      ...Object.values(createGeneratedOpenCodeV2Plugins("direct")),
    ];
    const reader = facadeFetchSource().join("\n");
    for (const source of sources) {
      expect(source.split(reader).join("")).not.toMatch(/\bfetch\(endpoint/u);
      if (source.includes("KEIKO_TOOL_FACADE_URL") && source.includes("facadeFetch(endpoint"))
        expect(source).toContain("async function facadeFetch(endpoint, init, assertOpen)");
    }
    // A V2 governed tool and its ask name their invocation's openness for every retry.
    const governed = Object.values(createGeneratedOpenCodeV2Plugins("native")).filter((source) =>
      source.includes("askForGovernedPermission(args, context, approvalProof, assertOpen)"),
    );
    expect(governed.length).toBeGreaterThan(0);
    for (const source of governed) {
      expect(source).toContain("body }, assertOpen);");
      expect(source).toContain("body }, () => assertInvocationOpen(context, ");
      expect(source).toContain("approvalProof, () => assertInvocationOpen(context, ");
    }
  });
});

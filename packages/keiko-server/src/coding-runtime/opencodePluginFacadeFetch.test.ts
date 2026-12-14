import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createGeneratedOpenCodeNativePolicyPlugin } from "./opencodeNativePolicyPlugin.js";
import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import { facadeFetchSource } from "./opencodePluginFacadeFetch.js";

type FacadeFetch = (endpoint: string, init: { readonly signal?: AbortSignal }) => Promise<Response>;

function facadeFetch(fetch: (endpoint: string) => Promise<Response>): FacadeFetch {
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
        expect(source).toContain("async function facadeFetch(endpoint, init)");
    }
  });
});

/**
 * The ONE reader of Keiko's busy answers for every generated plugin client (#4698 lab audit): the
 * native policy hook, the governed tools, their v2 permission ask and the Web Search provider all
 * reach the tool facade through it. A busy answer (429) waits as long as its `Retry-After` says,
 * at most 30 seconds a time, and asks again, bounded only by the caller's own signal; it never
 * reaches the model or a policy as a refusal. Every other answer goes back to the caller, whose
 * own rules decide (410 is a paused run's interruption, a decision is a decision).
 */
export function facadeFetchSource(): readonly string[] {
  return [
    "async function facadeFetch(endpoint, init) {",
    "  for (;;) {",
    "    const response = await fetch(endpoint, init);",
    "    if (response.status !== 429) return response;",
    "    await response.body?.cancel();",
    '    const seconds = Number(response.headers.get("retry-after"));',
    "    const waitMs = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 30) * 1000 : 1000;",
    "    await new Promise((resolve, reject) => {",
    "      const signal = init.signal;",
    "      if (signal?.aborted) { reject(signal.reason); return; }",
    '      const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, waitMs);',
    "      function stop() { clearTimeout(timer); reject(signal.reason); }",
    '      signal?.addEventListener("abort", stop, { once: true });',
    "    });",
    "  }",
    "}",
  ];
}

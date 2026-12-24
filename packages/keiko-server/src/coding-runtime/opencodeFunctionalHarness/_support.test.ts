import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import {
  functionalPromptText,
  openCodeFixtureSecrets,
  portableStage,
  routeReportingFetch,
  type ObservedChild,
} from "./_support.js";

describe("functional OpenCode portable staging", () => {
  // Staging blocks the event loop for seconds with the real binary. A connection the client keeps
  // alive across that block is closed by OpenCode in the meantime and then reused: ECONNRESET.
  it("finishes staging before the first client request, once, and removes the staged folder", async () => {
    const events: string[] = [];
    const stage = portableStage((testRoot) => {
      writeFileSync(join(testRoot, "binary"), "staged");
      events.push("staged");
      return testRoot;
    });
    const roots: string[] = [];
    for (const turn of ["first", "second"]) {
      await stage.before((root) => {
        roots.push(root);
        events.push(`${turn}-request`);
        return Promise.resolve();
      });
    }
    expect(events).toEqual(["staged", "first-request", "second-request"]);
    expect(roots[1]).toBe(roots[0]);
    stage.dispose();
    expect(existsSync(roots[0] ?? "")).toBe(false);
  });

  it("opens no client when staging fails", async () => {
    let opened = false;
    const stage = portableStage<string>(() => {
      throw new Error("staging-failed");
    });
    await expect(
      stage.before(() => {
        opened = true;
        return Promise.resolve();
      }),
    ).rejects.toThrow("staging-failed");
    expect(opened).toBe(false);
    stage.dispose();
  });
});

describe("functional OpenCode request failures", () => {
  const reset = (): Promise<Response> =>
    Promise.reject(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      }),
    );

  const fakeChild = (
    state: { exitCode: number | null; signalCode: NodeJS.Signals | null } = {
      exitCode: null,
      signalCode: null,
    },
  ): ObservedChild & { exitCode: number | null; stdout: PassThrough; stderr: PassThrough } =>
    Object.assign(new EventEmitter(), state, {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });

  const failure = async (fetch: typeof globalThis.fetch): Promise<string> => {
    const error: unknown = await fetch("http://127.0.0.1:9/api/info").catch((e: unknown) => e);
    return error instanceof Error ? error.message : "no-error";
  };

  it.each([
    [{ exitCode: null, signalCode: null }, "running"],
    [{ exitCode: 3, signalCode: null }, "exit-3"],
    [{ exitCode: null, signalCode: "SIGKILL" as const }, "SIGKILL"],
  ])("names the route and the child's state without query or body (%#)", async (child, state) => {
    const fetch = routeReportingFetch(fakeChild(child), { send: reset, settleMs: 0 });
    await expect(
      fetch("http://127.0.0.1:9/api/session?location=%2Fprivate", {
        method: "POST",
        body: "secret-body",
      }),
    ).rejects.toThrow(
      new Error(`opencode-request-failed POST /api/session ECONNRESET child=${state}`),
    );
  });

  it("waits for a crashing child to report its exit and last output", async () => {
    const child = fakeChild();
    const fetch = routeReportingFetch(child, {
      send: () => {
        setImmediate(() => {
          child.stderr.write("panic: segmentation fault\n");
          child.exitCode = 139;
          child.emit("close");
        });
        return reset();
      },
    });
    await expect(failure(fetch)).resolves.toBe(
      "opencode-request-failed GET /api/info ECONNRESET child=exit-139\n" +
        "child stderr:\n  | panic: segmentation fault",
    );
  });

  it("bounds the output to the last lines and bytes of each stream", async () => {
    const child = fakeChild();
    const fetch = routeReportingFetch(child, { send: reset, settleMs: 0 });
    for (let line = 0; line < 100; line += 1) child.stdout.write(`line-${String(line)}\n`);
    child.stderr.write(`${"x".repeat(10_000)}\nlast words\n`);
    const message = await failure(fetch);
    expect(message).toContain("line-99");
    expect(message).not.toContain("line-89\n");
    expect(message).toContain("last words");
    expect(Buffer.byteLength(message)).toBeLessThan(2_300);
  });

  it("drops the partial line a cut leaves behind", async () => {
    const child = fakeChild();
    const fetch = routeReportingFetch(child, { send: reset, settleMs: 0 });
    const secret = "fixture-split-capability";
    const rest = "\nlast words\n";
    // The retained 64 KiB start seven characters into the secret.
    const filler = "a".repeat(64 * 1_024 + 7 - secret.length - "\n/tmp/".length - rest.length);
    child.stderr.write(`${secret}\n/tmp/${filler}${rest}`);
    const message = await failure(fetch);
    expect(message).not.toContain(secret.slice(7));
    expect(message).toContain("<temp-path>\n  | last words");
  });

  it("discards the rest of a cut line until its newline arrives", async () => {
    const child = fakeChild();
    const secret = "fixture-split-capability";
    const fetch = routeReportingFetch(child, { send: reset, settleMs: 0, secrets: [secret] });
    child.stderr.write(`${"x".repeat(70_000)}${secret.slice(0, 7)}`);
    child.stderr.write(secret.slice(7, 12));
    child.stderr.write(`${secret.slice(12)}\nnext line\n`);
    await expect(failure(fetch)).resolves.toBe(
      "opencode-request-failed GET /api/info ECONNRESET child=running\n" +
        "child stderr:\n  | next line",
    );
  });

  it("redacts secrets and temporary paths, also across chunks", async () => {
    const child = fakeChild();
    const password = "pw-0123456789abcdefghij";
    const capability = "fixture-facade-capability";
    const basic = Buffer.from(`opencode:${password}`).toString("base64");
    const temporary = join(tmpdir(), "keiko-native-x", "state", "db");
    const fetch = routeReportingFetch(child, {
      send: reset,
      settleMs: 0,
      secrets: openCodeFixtureSecrets(password, capability),
    });
    child.stderr.write(`auth ${password.slice(0, 7)}`);
    child.stdout.write("interleaved\n");
    child.stderr.write(`${password.slice(7)} ${capability} ${basic}\n`);
    child.stderr.write(`header=${encodeURIComponent(basic)}\n`);
    child.stderr.write(`open ${temporary} /private/var/folders/ab/T/y /tmp/z\n`);
    child.stderr.write(
      "q=%2Fprivate%2Fvar%2Ffolders%2Fab%2Fy&token=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n",
    );
    const message = await failure(fetch);
    const encoded = encodeURIComponent(basic);
    for (const leaked of [
      password,
      password.slice(7),
      capability,
      basic,
      encoded,
      "keiko-native-x",
    ])
      expect(message).not.toContain(leaked);
    expect(message).not.toMatch(/var\/folders|var%2Ffolders|\/tmp\/z|ghp_/u);
    expect(message).toContain("interleaved");
    expect(message).toContain("<temp-path>");
  });

  it("leaves a caller's own abort untouched", async () => {
    const aborted = new DOMException("aborted", "AbortError");
    const fetch = routeReportingFetch(fakeChild(), { send: () => Promise.reject(aborted) });
    await expect(
      fetch("http://127.0.0.1:9/api/info", { signal: AbortSignal.abort() }),
    ).rejects.toBe(aborted);
  });
});

describe("functional OpenCode prompt parsing", () => {
  it("forwards the accepted intent and following untrusted context in order", () => {
    const intent = "Implement the accepted task";
    const context = "<untrusted-issue-context>review this boundary</untrusted-issue-context>";

    expect(
      functionalPromptText(
        JSON.stringify({
          text: `${intent}\n\n${context}`,
        }),
      ),
    ).toBe(`${intent}\n\n${context}`);
  });

  it.each([{ parts: [{ type: "image", text: "not-text" }] }, { text: 7 }, {}])(
    "refuses malformed or non-text V2 prompt bodies",
    (body) => {
      expect(functionalPromptText(JSON.stringify(body))).toBe("");
    },
  );
});

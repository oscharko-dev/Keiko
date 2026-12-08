import { describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import type { GitHubOperationRequest } from "@oscharko-dev/keiko-connectors/github-provider";
import { requestGatewayGitHubRead, type GitHubGatewayHttpOptions } from "./githubHttpProbe.js";
import { GITHUB_JOB_LOG_LIMIT_BYTES, GITHUB_JOB_LOG_TAIL_BYTES } from "./githubJobLog.js";

const TOKEN = "synthetic-connection-token-only";
const STORAGE =
  "https://productionresultssa1.blob.core.windows.net/actions-results/job.txt?sig=signed-fixture";
const LOG_ROUTE: GitHubOperationRequest = {
  kind: "rest",
  accept: "log",
  path: "/repositories/8/actions/jobs/77/logs",
  query: new URLSearchParams(),
};
type LogWrite = ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"];

function hosted(): Parameters<typeof requestGatewayGitHubRead>[1] {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new Error("Missing GitHub target");
  return { endpoints, addressClass: "public" };
}

function redirect(location: string | undefined): Response {
  return new Response(null, {
    status: 302,
    headers: location === undefined ? {} : { location },
  });
}

interface Wire {
  readonly fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;
  readonly write: ReturnType<typeof vi.fn<LogWrite>>;
  readonly options: GitHubGatewayHttpOptions;
}

/** GitHub's log route answers with `first`; the storage answers every later request. */
function wire(first: Response, storage: () => Response = () => new Response("log")): Wire {
  let calls = 0;
  const fetchImpl = vi.fn<typeof fetch>(() => {
    calls += 1;
    return Promise.resolve(calls === 1 ? first : storage());
  });
  const write = vi.fn<LogWrite>();
  const options: GitHubGatewayHttpOptions = {
    fetchImpl,
    gatewayLog: () => ({ write }),
    resolveToken: () => TOKEN,
    correlationId: "corr-log",
  };
  return { fetchImpl, write, options };
}

function checkLog(write: ReturnType<typeof vi.fn<LogWrite>>): string {
  const event = write.mock.calls.find(([entry]) => entry.op === "github.check-log.read")?.[0];
  if (event === undefined) throw new Error("The log read was not recorded");
  return formatActivityLogProofLine(event);
}

function headersOf(call: Parameters<typeof fetch> | undefined): Headers {
  return new Headers(call?.[1]?.headers);
}

describe("a failed job's log through GitHub's one redirect (owner decision 2026-12-08)", () => {
  it("reads the storage without the GitHub credential and records a body-free line", async () => {
    const log = "2026-12-08T10:00:00.0000000Z ##[error]Process completed with exit code 1.\n";
    const { fetchImpl, write, options } = wire(redirect(STORAGE), () => new Response(log));
    const result = await requestGatewayGitHubRead(options, hosted(), LOG_ROUTE);
    expect(result).toMatchObject({ kind: "response", status: 200, body: log });
    expect(result).not.toHaveProperty("truncated");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [api, storage] = fetchImpl.mock.calls;
    expect(api?.[0]).toBe("https://api.github.com/repositories/8/actions/jobs/77/logs");
    expect(headersOf(api).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(storage?.[0]).toBe(STORAGE);
    const sent = headersOf(storage);
    expect(sent.get("authorization")).toBeNull();
    expect(sent.get("x-github-api-version")).toBeNull();
    expect([...sent.keys()]).toEqual(["accept"]);
    const line = checkLog(write);
    expect(expectActivityLogProof("github.check-log.read.body-free", line)).toMatchObject({
      outcome: "read",
      storage: "github-storage",
      bytes: log.length,
      tailBytes: log.length,
    });
    for (const secret of [TOKEN, "productionresultssa1", "signed-fixture", "exit code"])
      expect(line).not.toContain(secret);
    expect(line).toContain("corr-log");
  });

  it.each([
    ["plain http", "http://productionresultssa1.blob.core.windows.net/job.txt"],
    ["user information", "https://user:pass@productionresultssa1.blob.core.windows.net/job.txt"],
    ["a relative address", "/job.txt"],
    ["no address", undefined],
    [
      "an address past its bound",
      `https://productionresultssa1.blob.core.windows.net/${"a".repeat(8_200)}`,
    ],
    ["a host that is not GitHub's log storage", "https://attacker.example/job.txt"],
  ])("refuses a redirect with %s before anything leaves Keiko", async (_case, location) => {
    const { fetchImpl, write, options } = wire(redirect(location));
    await expect(requestGatewayGitHubRead(options, hosted(), LOG_ROUTE)).resolves.toEqual({
      kind: "transport-failure",
      reason: "target-refused",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(
      expectActivityLogProof("github.check-log.read.body-free", checkLog(write)),
    ).toMatchObject({ outcome: "redirect-refused" });
  });

  it("never sends a storage address that spells the credential", async () => {
    const { fetchImpl, write, options } = wire(redirect(`${STORAGE}&leak=${TOKEN}`));
    await expect(requestGatewayGitHubRead(options, hosted(), LOG_ROUTE)).resolves.toEqual({
      kind: "transport-failure",
      reason: "credential-reflected",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const line = checkLog(write);
    expect(line).not.toContain(TOKEN);
    expect(expectActivityLogProof("github.check-log.read.body-free", line)).toMatchObject({
      outcome: "credential-reflected",
    });
  });

  it.each([
    [
      "a storage that cannot be reached",
      (): Response => {
        throw new TypeError("fetch failed");
      },
    ],
    [
      "a storage whose answer breaks off",
      (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller): void {
              controller.enqueue(new TextEncoder().encode("##[group]Run npm test\n"));
              controller.error(new TypeError("connection reset"));
            },
          }),
        ),
    ],
  ])("records %s and keeps the transport's own reason", async (_case, storage) => {
    const { write, options } = wire(redirect(STORAGE), storage);
    const result = await requestGatewayGitHubRead(options, hosted(), LOG_ROUTE);
    expect(result).toMatchObject({ kind: "transport-failure", reason: "unreachable" });
    const line = checkLog(write);
    expect(expectActivityLogProof("github.check-log.read.body-free", line)).toMatchObject({
      outcome: "unreachable",
      storage: "github-storage",
    });
    for (const secret of [TOKEN, "productionresultssa1", "signed-fixture"])
      expect(line).not.toContain(secret);
    expect(line).toContain("corr-log");
  });

  it("follows exactly one redirect: a second one from the storage is refused", async () => {
    const { fetchImpl, write, options } = wire(redirect(STORAGE), () => redirect(STORAGE));
    await expect(requestGatewayGitHubRead(options, hosted(), LOG_ROUTE)).resolves.toEqual({
      kind: "transport-failure",
      reason: "target-refused",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(
      expectActivityLogProof("github.check-log.read.body-free", checkLog(write)),
    ).toMatchObject({ outcome: "redirect-refused", storage: "github-storage" });
  });

  it("reports a storage refusal as an unreadable log, not as a partial read", async () => {
    const { write, options } = wire(
      redirect(STORAGE),
      () => new Response("denied", { status: 403 }),
    );
    const result = await requestGatewayGitHubRead(options, hosted(), LOG_ROUTE);
    expect(result).toMatchObject({
      kind: "response",
      status: 200,
      body: undefined,
      truncated: false,
    });
    expect(
      expectActivityLogProof("github.check-log.read.body-free", checkLog(write)),
    ).toMatchObject({ outcome: "storage-refused" });
  });

  it("stops reading a log past its bound and reports it too large", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller): void {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const { write, options } = wire(redirect(STORAGE), () => new Response(endless));
    const result = await requestGatewayGitHubRead(options, hosted(), LOG_ROUTE);
    expect(result).toMatchObject({ kind: "response", body: undefined, truncated: true });
    expect(sent).toBeLessThanOrEqual(GITHUB_JOB_LOG_LIMIT_BYTES + 2 * chunk.byteLength);
    expect(
      expectActivityLogProof("github.check-log.read.body-free", checkLog(write)),
    ).toMatchObject({ outcome: "too-large", storage: "github-storage" });
  });

  it("refuses a log that spells the credential", async () => {
    const { write, options } = wire(redirect(STORAGE), () => new Response(`token=${TOKEN}\n`));
    await expect(requestGatewayGitHubRead(options, hosted(), LOG_ROUTE)).resolves.toEqual({
      kind: "transport-failure",
      reason: "credential-reflected",
    });
    const line = checkLog(write);
    expect(line).not.toContain(TOKEN);
    expect(expectActivityLogProof("github.check-log.read.body-free", line)).toMatchObject({
      outcome: "credential-reflected",
    });
  });

  it("keeps the end of a long log from a line start and a whole character", async () => {
    const head = `${"é".repeat(GITHUB_JOB_LOG_TAIL_BYTES)}\n`;
    const tail = "Step 4/4 failed\n##[error]Process completed with exit code 2.\n";
    const { write, options } = wire(redirect(STORAGE), () => new Response(`${head}${tail}`));
    const result = await requestGatewayGitHubRead(options, hosted(), LOG_ROUTE);
    if (result.kind !== "response" || typeof result.body !== "string")
      throw new Error("The log was not read");
    expect(result.body).toBe(tail);
    expect(result.body).not.toContain("\uFFFD");
    expect(
      expectActivityLogProof("github.check-log.read.body-free", checkLog(write)),
    ).toMatchObject({ outcome: "read", tailBytes: GITHUB_JOB_LOG_TAIL_BYTES });
  });

  it("records GitHub answering the log route without its redirect", async () => {
    const { fetchImpl, write, options } = wire(new Response("unexpected"));
    await expect(requestGatewayGitHubRead(options, hosted(), LOG_ROUTE)).resolves.toMatchObject({
      kind: "response",
      status: 200,
      body: undefined,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(
      expectActivityLogProof("github.check-log.read.body-free", checkLog(write)),
    ).toMatchObject({ outcome: "no-redirect" });
  });

  it("reads GitHub's refusal of the log route like any other refusal", async () => {
    const { fetchImpl, options } = wire(Response.json({ message: "Not Found" }, { status: 404 }));
    await expect(requestGatewayGitHubRead(options, hosted(), LOG_ROUTE)).resolves.toMatchObject({
      kind: "response",
      status: 404,
      body: { message: "Not Found" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another route", { ...LOG_ROUTE, path: "/repositories/8/actions/runs/77/logs" }],
    ["a query", { ...LOG_ROUTE, query: new URLSearchParams({ page: "2" }) }],
    ["a body", { ...LOG_ROUTE, body: "{}" }],
    ["a zero job", { ...LOG_ROUTE, path: "/repositories/8/actions/jobs/0/logs" }],
  ])("sends no log read with %s", async (_case, request) => {
    const { fetchImpl, options } = wire(redirect(STORAGE));
    await expect(requestGatewayGitHubRead(options, hosted(), request)).resolves.toEqual({
      kind: "transport-failure",
      reason: "target-refused",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reads an Enterprise Server's own storage inside its address class", async () => {
    const endpoints = githubConnectionEndpoints("https://10.20.30.40");
    if (endpoints === undefined) throw new Error("Missing Enterprise Server target");
    const location = "https://10.20.30.41/actions-logs/job.txt?sig=fixture";
    const { fetchImpl, write, options } = wire(redirect(location), () => new Response("done\n"));
    await expect(
      requestGatewayGitHubRead(options, { endpoints, addressClass: "private" }, LOG_ROUTE),
    ).resolves.toMatchObject({ kind: "response", body: "done\n" });
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(location);
    expect(headersOf(fetchImpl.mock.calls[1]).get("authorization")).toBeNull();
    expect(
      expectActivityLogProof("github.check-log.read.body-free", checkLog(write)),
    ).toMatchObject({ outcome: "read", storage: "other" });
  });
});

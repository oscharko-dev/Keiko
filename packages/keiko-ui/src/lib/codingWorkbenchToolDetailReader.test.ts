import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingSafeActivityToolDetail } from "@oscharko-dev/keiko-contracts";

import { getCodingAppSessionToolDetail } from "./coding-app-session-channel-api";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "./client-diagnostics";
import {
  CodingWorkbenchToolDetailReader,
  TOOL_DETAIL_READ_CONCURRENCY,
  type CodingWorkbenchToolDetails,
} from "./codingWorkbenchToolDetailReader";

vi.mock("./coding-app-session-channel-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./coding-app-session-channel-api")>();
  return { ...actual, getCodingAppSessionToolDetail: vi.fn() };
});

const detailRequest = vi.mocked(getCodingAppSessionToolDetail);
const RUN = "run-1";

function detail(callId: string): CodingSafeActivityToolDetail {
  return {
    schemaVersion: "1",
    runId: RUN,
    callId,
    command: { text: `echo ${callId} private-case`, truncated: false },
  };
}

let latest: CodingWorkbenchToolDetails = new Map();
let reports: string[] = [];
let reader: CodingWorkbenchToolDetailReader;

beforeEach(() => {
  reports = [];
  latest = new Map();
  setClientDiagnosticWriter((text) => reports.push(text));
  reader = new CodingWorkbenchToolDetailReader(RUN, (details) => {
    latest = details;
  });
});

afterEach(() => {
  reader.dispose();
  detailRequest.mockReset();
  resetClientDiagnosticWriter();
});

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("CodingWorkbenchToolDetailReader (#4586)", () => {
  it("reads a shown call once and holds its texts", async () => {
    detailRequest.mockImplementation(({ callId }) =>
      Promise.resolve({ schemaVersion: "1", detail: detail(callId) }),
    );
    reader.want("call-1");
    reader.want("call-1");
    expect(latest.get("call-1")).toEqual({ status: "reading" });
    await settled();
    expect(latest.get("call-1")).toEqual({ status: "read", detail: detail("call-1") });
    reader.want("call-1");
    expect(detailRequest).toHaveBeenCalledTimes(1);
    expect(detailRequest).toHaveBeenCalledWith({ runId: RUN, callId: "call-1" }, expect.anything());
  });

  it("marks a call the server no longer holds as gone, without a diagnostic", async () => {
    detailRequest.mockResolvedValue({ schemaVersion: "1", detail: null });
    reader.want("call-gone");
    await settled();
    expect(latest.get("call-gone")).toEqual({ status: "gone" });
    expect(reports).toEqual([]);
  });

  it("reports a failed read body-free and reads it again only on retry", async () => {
    detailRequest.mockRejectedValueOnce(new Error("network private-case"));
    reader.want("call-1");
    await settled();
    expect(latest.get("call-1")).toEqual({ status: "failed" });
    expect(reports).toHaveLength(1);
    expect(reports.join("")).not.toContain("call-1");
    reader.want("call-1");
    expect(detailRequest).toHaveBeenCalledTimes(1);
    detailRequest.mockResolvedValueOnce({ schemaVersion: "1", detail: detail("call-1") });
    reader.retry("call-1");
    await settled();
    expect(latest.get("call-1")).toEqual({ status: "read", detail: detail("call-1") });
    // A retry of a call that did not fail asks nothing.
    reader.retry("call-1");
    expect(detailRequest).toHaveBeenCalledTimes(2);
  });

  it("reads at most a few calls at once and the rest as earlier reads end", async () => {
    const pending: (() => void)[] = [];
    detailRequest.mockImplementation(
      ({ callId }) =>
        new Promise((resolve) => {
          pending.push(() => {
            resolve({ schemaVersion: "1", detail: detail(callId) });
          });
        }),
    );
    for (let index = 0; index < TOOL_DETAIL_READ_CONCURRENCY + 3; index += 1) {
      reader.want(`call-${String(index)}`);
    }
    expect(detailRequest).toHaveBeenCalledTimes(TOOL_DETAIL_READ_CONCURRENCY);
    pending.shift()?.();
    await settled();
    expect(detailRequest).toHaveBeenCalledTimes(TOOL_DETAIL_READ_CONCURRENCY + 1);
  });

  it("publishes nothing after it is disposed", async () => {
    detailRequest.mockResolvedValue({ schemaVersion: "1", detail: detail("call-1") });
    reader.want("call-1");
    reader.dispose();
    await settled();
    expect(latest.get("call-1")).toEqual({ status: "reading" });
    reader.want("call-2");
    expect(latest.has("call-2")).toBe(false);
  });
});

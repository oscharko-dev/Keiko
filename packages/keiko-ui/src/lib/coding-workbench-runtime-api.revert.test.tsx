import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodingWorkbenchRevertBar } from "../app/components/desktop/widgets/coding-workbench/CodingWorkbenchRevert";
import { getCodingWorkbenchRuntimeRevertState } from "./coding-workbench-runtime-api";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const COUNTS = { staged: false, fileCount: 0, additions: 0, deletions: 0 } as const;

describe("the revert state read through the real browser validator", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts a server-shaped unsettled state and shows the notice", async () => {
    const payload = { session: "active", revert: { ...COUNTS, unsettled: true } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(payload)));

    const read = await getCodingWorkbenchRuntimeRevertState("run-1");
    render(
      <CodingWorkbenchRevertBar revert={read.revert ?? null} busy={false} onRevert={vi.fn()} />,
    );

    expect(read.revert?.unsettled).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent("The undo is not finished");
  });

  it("accepts an incomplete-index state", async () => {
    const payload = { session: "active", revert: { ...COUNTS, indexIncomplete: true } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(payload)));

    await expect(getCodingWorkbenchRuntimeRevertState("run-1")).resolves.toMatchObject({
      revert: { indexIncomplete: true },
    });
  });

  it("rejects a flag that is not a boolean", async () => {
    const payload = { session: "active", revert: { ...COUNTS, unsettled: "yes" } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(payload)));

    await expect(getCodingWorkbenchRuntimeRevertState("run-1")).rejects.toBeDefined();
  });
});

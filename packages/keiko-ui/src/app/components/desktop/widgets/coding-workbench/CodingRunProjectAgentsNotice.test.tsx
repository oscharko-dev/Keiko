import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";
import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { CodingRunProjectAgentsNotice } from "./CodingRunProjectAgentsNotice";

const EVENT: CodingWorkbenchRuntimeSseEvent = {
  schemaVersion: "1",
  cursor: "run-1:4",
  sequence: 4,
  occurredAt: "2026-11-28T05:00:00.000Z",
  kind: "runtime-event",
  runId: "run-1",
  state: "running",
  revision: 4,
  eventKind: "native-project-agents-refused",
  refusedProjectAgents: [{ name: "guarded", reason: "restriction" }],
};

describe("the project agents notice", () => {
  it("informs in the calm live region, never as an alert", async () => {
    const { container } = render(
      <CodingRunProjectAgentsNotice run={{ runId: "run-1" }} events={[EVENT]} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Not offered in this run: guarded.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect((await axe(container)).violations).toEqual([]);
  });

  it("still tells after a page loaded again found the run ended and its events gone", () => {
    render(
      <CodingRunProjectAgentsNotice
        run={{ runId: "run-1", refusedProjectAgents: [{ name: "bench", reason: "unsupported" }] }}
        events={[]}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("bench");
  });

  it.each([undefined, "run-2"])("says nothing of another run's agents (%s)", (runId) => {
    render(<CodingRunProjectAgentsNotice run={{ runId }} events={[EVENT]} />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    // Empty, it takes no room in the transcript.
    expect(screen.getByRole("status")).toHaveClass("sr-only");
  });
});

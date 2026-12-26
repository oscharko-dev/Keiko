import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";
import type { CodingWorkbenchReplacedAgentModel } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { CodingRunAgentModelsNotice, replacedAgentModelsText } from "./CodingRunAgentModelsNotice";
import { translateCodingWorkbench, type CodingWorkbenchTranslate } from "./coding-workbench-i18n";

const event = (
  replacedAgentModels: readonly CodingWorkbenchReplacedAgentModel[],
): CodingWorkbenchRuntimeSseEvent => ({
  schemaVersion: "1",
  cursor: "run-1:4",
  sequence: 4,
  occurredAt: "2026-12-24T05:00:00.000Z",
  kind: "runtime-event",
  runId: "run-1",
  state: "running",
  revision: 4,
  eventKind: "native-agent-models-refused",
  refusedAgentModelCount: 1,
  replacedAgentModels,
});
const REVIEWER = { agent: "reviewer", wanted: "lab/gone", used: "gemma-large" };

describe("the agent models notice", () => {
  it("names agent, wish and used model calmly, never as an alert", async () => {
    const { container } = render(
      <CodingRunAgentModelsNotice run={{ runId: "run-1" }} events={[event([REVIEWER])]} />,
    );
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("reviewer (asks for lab/gone, runs on gemma-large)");
    expect(notice).toHaveTextContent("Activate the model in Settings");
    expect(screen.queryByRole("alert")).toBeNull();
    expect((await axe(container)).violations).toEqual([]);
  });

  it.each([undefined, "run-2"])("says nothing of another run's agents (%s)", (runId) => {
    render(<CodingRunAgentModelsNotice run={{ runId }} events={[event([REVIEWER])]} />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    // Empty, it takes no room in the transcript.
    expect(screen.getByRole("status")).toHaveClass("sr-only");
  });

  it("still tells after a page loaded again found the run ended and its events gone", () => {
    render(
      <CodingRunAgentModelsNotice
        run={{ runId: "run-1", replacedAgentModels: [REVIEWER] }}
        events={[]}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("reviewer (asks for lab/gone");
  });

  it("says nothing when no agent of the run got another model", () => {
    render(<CodingRunAgentModelsNotice run={{ runId: "run-1" }} events={[event([])]} />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it.each([
    ["en", "bench (asks for an unreadable model name, runs on another model)"],
    ["de", "bench (gewünscht: ein nicht lesbarer Modellname, benutzt: ein anderes Modell)"],
  ] as const)("lists several agents and says in %s what it cannot name", (language, text) => {
    const translate: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench(language, key, values);
    const sentence = replacedAgentModelsText([REVIEWER, { agent: "bench" }], translate);
    expect(sentence).toContain("reviewer (");
    expect(sentence).toContain(`; ${text}`);
  });
});

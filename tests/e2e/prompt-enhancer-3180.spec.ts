import { expect, test, type APIRequestContext } from "@playwright/test";

// Issue #3180 intent boundaries. The interface does not offer the Prompt Enhancer window since the
// owner decision of 2026-12-18 (#4846), so this pin moved from the window to the governed route the
// window calls, POST /api/prompt-enhancement; the decided intent and role are the same values the
// window shows. Restore the UI journey from git history together with the window.

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" } as const;

const AUDITED_DECISION_PROMPT =
  "Bereite eine belastbare Entscheidung über die Einführung eines Wissensmanagement-Tools vor. " +
  "Alternativen, Budget, Nutzerzahl, Entscheidungskriterien und Zeitrahmen sind noch unbekannt.";

const FACTUAL_DECISION_QUESTION =
  "Was war die Entscheidung über die Einführung eines Wissensmanagement-Tools?";

const TRAVEL_COMPOUND_PROMPT =
  "Plane eine Reise nach Japan; berücksichtige Alternativen und eine Entscheidungstabelle für das Budget.";

interface Enhancement {
  readonly analysis: { readonly taskClass: string };
  readonly renderedPrompt: string;
}

async function enhance(request: APIRequestContext, text: string): Promise<Enhancement> {
  const response = await request.post("/api/prompt-enhancement", {
    headers: MUTATION_HEADERS,
    data: { text },
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as Enhancement;
}

test.describe("Issue #3180 Prompt Enhancer intent boundaries", () => {
  test("keeps German decision, factual, and travel intents distinct on the governed route", async ({
    request,
  }) => {
    const decision = await enhance(request, AUDITED_DECISION_PROMPT);
    expect(decision.analysis.taskClass).toBe("decision-support");
    expect(decision.renderedPrompt).toContain("You are a decision-support analyst.");
    expect(decision.renderedPrompt).not.toMatch(
      /travel planner|itinerary|lodging|visa|destination/iu,
    );

    const factual = await enhance(request, FACTUAL_DECISION_QUESTION);
    expect(factual.analysis.taskClass).toBe("factual-qa");
    expect(factual.renderedPrompt).toContain("You are a careful, accurate assistant.");
    expect(factual.renderedPrompt).not.toContain("decision-support analyst");

    const travel = await enhance(request, TRAVEL_COMPOUND_PROMPT);
    expect(travel.analysis.taskClass).toBe("decision-support");
    expect(travel.renderedPrompt).toContain("You are an expert travel planner.");
    expect(travel.renderedPrompt).not.toContain("decision-support analyst");
  });
});

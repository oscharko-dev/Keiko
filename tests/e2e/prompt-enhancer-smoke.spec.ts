// Prompt Enhancer browser smoke (Epic #1307, Issue #1314). Drives the governed BFF route
// POST /api/prompt-enhancement through the running server.
//
// The interface does not offer the Prompt Enhancer window since the owner decision of 2026-12-18
// (#4846), so its UI workflow journeys left this suite with it; interface-hidden-surfaces-4846
// proves the window cannot be reached. Restore them from git history together with the window.
//
// Tagged @smoke so the Studio browser quality gate exercises it. The default path is
// deterministic-only; model-assisted refinement is covered by package-level tests.

import { expect, test } from "@playwright/test";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" } as const;

test.describe("Prompt Enhancer @smoke", () => {
  test("BFF route returns a governed, content-light enhancement", async ({ request }) => {
    const response = await request.post("/api/prompt-enhancement", {
      headers: MUTATION_HEADERS,
      data: { text: "Summarize the quarterly revenue report into three bullet points." },
    });
    expect(response.status()).toBe(200);
    const body = (await response.json()) as {
      schemaVersion: string;
      enhancedPrompt: { role: string; safetyRules: string[] };
      candidates: { scorecards: unknown[] };
      safety: { decision: string };
      modelRouting: { availability: string };
      groundingReadiness: { status: string };
      evidence: { status: string; manifestUrl?: string };
      renderedPrompt: string;
    };
    expect(body.schemaVersion).toBe("1");
    expect(body.enhancedPrompt.role.length).toBeGreaterThan(0);
    expect(body.enhancedPrompt.safetyRules.length).toBeGreaterThan(0);
    expect(body.candidates.scorecards.length).toBeGreaterThan(0);
    expect(["accepted", "requires-human-review", "rejected"]).toContain(body.safety.decision);
    expect(body.modelRouting.availability).toBe("not-requested");
    expect(body.groundingReadiness.status).toBeTruthy();
    expect(body.evidence.status).toBe("recorded");
    expect(body.evidence.manifestUrl).toContain("/api/prompt-enhancement/evidence/");
    expect(body.renderedPrompt).toContain("## Role");
  });
});

test.describe("Prompt Enhancer large prompt @smoke", () => {
  test("BFF route handles a large prompt", async ({ request }) => {
    const response = await request.post("/api/prompt-enhancement", {
      headers: MUTATION_HEADERS,
      data: {
        text: `Summarize this implementation plan.\n${"Scope and constraints. ".repeat(1800)}`,
      },
    });
    expect(response.status()).toBe(200);
    const body = (await response.json()) as {
      renderedPrompt: string;
      evidence: { status: string };
    };
    expect(body.renderedPrompt).toContain("## Role");
    expect(body.evidence.status).toBe("recorded");
  });
});

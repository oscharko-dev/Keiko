import { describe, expect, it } from "vitest";
import { withScriptedBrowserModel } from "../testing/github-chat-lab/browser-model-fixture.mjs";

const operation = { operation: "github_pull_request", number: 7 };
const read = { name: "github_read", args: operation };
const write = { name: "github_write", args: { operation: "github_mark_ready", number: 7 } };
async function attempt(scenario, names, completed = false) {
  const turns = new Map([["fixture", { id: "turn", reply: "Done.", ...scenario }]]);
  return withScriptedBrowserModel(
    turns,
    "synthetic-secret",
    async (config, observations) => {
      const response = await globalThis.fetch(config.providers[0].baseUrl + "/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          messages: [
            { role: "user", content: "fixture" },
            ...(completed ? [{ role: "tool", content: "{}" }] : []),
          ],
          tools: names.map((name) => ({ type: "function", function: { name } })),
        }),
      });
      return [response.status, observations.failures];
    },
    { verifyToolCalling: false },
  );
}
describe("scripted browser catalog guard", () => {
  it.each([{ operations: [operation] }, { calls: [read] }])(
    "requires a read-only offering for each read scenario format",
    async (scenario) => {
      await expect(attempt(scenario, ["github_read", "github_describe"])).resolves.toEqual([
        200, 0,
      ]);
      for (const alias of [
        "github_write",
        "github_resolve_thread",
        "github_merge_pull_request",
        "github_reply_to_review_comment",
        "github_unrecognized",
      ]) {
        await expect(attempt(scenario, ["github_read", alias])).resolves.toEqual([500, 1]);
      }
      await expect(attempt(scenario, ["github_read", "github_write"], true)).resolves.toEqual([
        500, 1,
      ]);
    },
  );
  it("permits only the dispatcher for a scenario explicitly calling it", async () => {
    await expect(
      attempt({ calls: [read, write] }, ["github_read", "github_write"]),
    ).resolves.toEqual([200, 0]);
    await expect(
      attempt({ calls: [write] }, ["github_write", "github_submit_review"]),
    ).resolves.toEqual([500, 1]);
    await expect(
      attempt({ calls: [{ name: "github_create_issue", args: {} }] }, ["github_create_issue"]),
    ).resolves.toEqual([500, 1]);
  });
});

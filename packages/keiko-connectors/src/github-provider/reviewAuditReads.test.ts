import { describe, expect, it } from "vitest";
import type { GitHubHttpReadResult } from "./provider.js";
import type { GitHubAuditPull } from "./reviewAudit.js";
import { readDismissals } from "./reviewAuditReads.js";

const repository = { id: 8, owner: "team", name: "product" };
const PULL: GitHubAuditPull = { number: 4, reviews: [], reviewsTruncated: false };

function reply(body: unknown, status = 200, more = false): GitHubHttpReadResult {
  // The dismissal events are read below one pull request, so the transport names that item.
  return { kind: "response", status, headers: new Headers(), body, more, insideRepository: true };
}

describe("why a pull request's dismissal events were not read (#4659)", () => {
  it.each([
    [
      "a refused read",
      (): GitHubHttpReadResult => reply({}, 403),
      { reason: "refused", refusal: "access-forbidden" },
    ],
    [
      "a missing issue",
      (): GitHubHttpReadResult => reply({}, 404),
      { reason: "refused", refusal: "github-target-not-found" },
    ],
    [
      "a page GitHub still holds past the bound",
      (): GitHubHttpReadResult => reply([], 200, true),
      { reason: "page-bound" },
    ],
    [
      "a row that is no object",
      (): GitHubHttpReadResult => reply(["x"]),
      { reason: "unreadable-row" },
    ],
  ])("names the closed reason for %s", async (_label, answer, gap): Promise<void> => {
    const done = await readDismissals(() => Promise.resolve(answer()), repository, PULL);
    expect(done).toMatchObject({ dismissalsUnavailable: true, dismissalsGap: gap });
  });

  it("marks nothing when every event page was read", async () => {
    const done = await readDismissals(() => Promise.resolve(reply([])), repository, PULL);
    expect(done).not.toHaveProperty("dismissalsUnavailable");
    expect(done).not.toHaveProperty("dismissalsGap");
  });
});

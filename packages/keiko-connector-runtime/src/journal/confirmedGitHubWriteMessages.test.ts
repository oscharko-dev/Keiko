import { describe, expect, it } from "vitest";
import { confirmedGitHubWriteMessage } from "./confirmedGitHubWriteMessages.js";

describe("the message of a refused confirmed GitHub write", () => {
  it("speaks of a merge only for a merge", () => {
    expect(
      confirmedGitHubWriteMessage("github.merge-pull-request", "confirmation-required"),
    ).toContain(
      "Keiko merges only when the person's own current message asks for exactly this merge.",
    );
    for (const operation of ["github.delete-branch", "github.publish-release"]) {
      const message = confirmedGitHubWriteMessage(operation, "confirmation-required");
      expect(message).not.toMatch(/merge/iu);
      expect(message).toContain("Nothing was changed on GitHub.");
    }
  });

  it("says nothing changed and asks for a new request after a moved pull request", () => {
    expect(confirmedGitHubWriteMessage("github.merge-pull-request", "pull-request-changed")).toBe(
      "The pull request or its base branch changed after the person confirmed. Nothing was changed on GitHub. Tell the person what changed. Do it only when the person asks for it again in a new message.",
    );
  });

  it("never claims that nothing changed when the outcome is unknown", () => {
    const message = confirmedGitHubWriteMessage("github.create-issue", "outcome-unknown");
    expect(message).not.toContain("Nothing was changed");
    expect(message).toContain("Do not repeat it");
  });

  it("answers an unlisted or prototype reason with the general refusal", () => {
    for (const reason of ["missing-permission", "constructor", "__proto__", ""]) {
      expect(confirmedGitHubWriteMessage("github.create-issue", reason)).toBe(
        "Keiko did not perform this GitHub action. Nothing was changed on GitHub. Tell the person the reason. Do it only when the person asks for it again in a new message.",
      );
    }
  });
});

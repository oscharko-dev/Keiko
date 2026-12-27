import { describe, expect, it } from "vitest";

import {
  pathIsDenied,
  pathIsDeniedAsync,
} from "../../../../packages/keiko-server/src/files-deny.js";
import { containsNumberedCompoundQueryTerm } from "../../../../packages/keiko-workspace/src/repoSearchQueryTerms.js";
import { connectedFollowUpConfiguration } from "../../../../packages/keiko-server/src/grounded-answer-activity.js";
import { focusDocumentPaths } from "../../../../packages/keiko-server/src/grounded-named-directory-focus.js";
import { createOpenCodeV2HistoryProjection } from "../../../../packages/keiko-server/src/coding-runtime/opencodeV2History.js";
import { CODE_INDEX_MAX_PARSED_SOURCE_BYTES } from "../../../../packages/keiko-workspace/src/codeIntelligence.js";
import { REASONING_HISTORY_TTL_MS } from "../../../../packages/keiko-model-gateway/src/reasoning-history.js";

// These are product contracts, deliberately independent of the constants in the implementation.
// Companion tests in the inventory send actual files and expired reasoning through the same owners.
function focused(paths: string[]): readonly string[] {
  return focusDocumentPaths(paths, ["books"], (file) => file.endsWith(".pdf"));
}

function history(): readonly string[] {
  const projection = createOpenCodeV2HistoryProjection();
  const answers = Array.from({ length: 48 }, (_, index) => ({
    id: "msg_" + String(index).padStart(6, "0"),
    type: "assistant",
    time: { created: index + 1 },
    content: [{ type: "text", text: "Completed " + String(index) }],
  }));
  const messages = [
    { id: "msg_prompt", type: "user", time: { created: 0 }, text: "Task" },
    ...answers,
  ];
  let checkpoint: number | undefined;
  return Array.from({ length: 258 }, () => {
    const plan = projection.readPlan(checkpoint);
    const start = messages.findIndex((message) => message.id === plan.anchorId);
    if (start === -1 && plan.anchorId !== undefined) throw new Error("Unrecognized history anchor");
    const page = start === -1 ? messages : messages.slice(start);
    const events = projection.project("ses_limit", page, checkpoint, { anchored: start !== -1 });
    checkpoint = events.at(-1)?.sequence ?? checkpoint;
    return projection.lastSync().readMode;
  });
}

describe("release lab production limit boundaries", () => {
  const books = Array.from({ length: 8 }, (_, index) => "books/" + String(index) + ".pdf");

  it("admits all eight focused documents even with unrelated candidates", () => {
    expect(focused(["other/0.pdf", "books/index.ts", ...books])).toEqual(books);
  });

  it("excludes the ninth eligible document without displacing an earlier one", () => {
    expect(focused([...books, "books/9.pdf"])).toEqual(books);
  });

  it("uses the documented 32 MiB parsed source grant", () => {
    expect(CODE_INDEX_MAX_PARSED_SOURCE_BYTES).toBe(32 * 1024 * 1024);
  });

  it("keeps the idle reasoning lifetime at thirty minutes", () => {
    expect(REASONING_HISTORY_TTL_MS).toBe(30 * 60 * 1000);
  });

  it("defaults to exactly one pass and respects explicit zero and one", () => {
    expect(connectedFollowUpConfiguration(undefined)).toEqual({
      passesMax: 1,
      disposition: "default",
    });
    expect(connectedFollowUpConfiguration("1")).toEqual({ passesMax: 1, disposition: "enabled" });
    expect(connectedFollowUpConfiguration("0")).toEqual({ passesMax: 0, disposition: "disabled" });
  });

  it("refuses extra or malformed passes and reports the invalid setting", () => {
    for (const setting of ["2", "-1", "1.5", "01", " 1", "true", ""]) {
      expect(connectedFollowUpConfiguration(setting)).toEqual({
        passesMax: 0,
        disposition: "invalid",
      });
    }
  });

  it("reuses the settled history tail for exactly 256 consecutive reads", () => {
    const modes = history();
    expect(modes[0]).toBe("full");
    expect(modes.slice(1, 257)).toEqual(Array.from({ length: 256 }, () => "tail"));
  });

  it("refuses another anchored read once 256 tail reads have elapsed", () => {
    expect(history()[257]).toBe("verify");
  });
});

describe("named contract exceptions", () => {
  it("admits a harmless document adjacent to the package configuration", async () => {
    const path = "examples/guide.md";
    expect(pathIsDenied(path)).toBe(false);
    await expect(pathIsDeniedAsync(path)).resolves.toBe(false);
  });

  it("refuses package configuration and vault names in ordinary and nested directories", async () => {
    for (const prefix of ["", "examples/", "examples/private/"]) {
      for (const name of ["keiko.config.json", "ordinary.vault"]) {
        expect(pathIsDenied(prefix + name)).toBe(true);
        await expect(pathIsDeniedAsync(prefix + name)).resolves.toBe(true);
      }
    }
  });

  it("retains complete numbered words at file and punctuation boundaries", () => {
    for (const phrase of ["release/Rack-204.txt", "Rack-204.", "[Rack-204]"]) {
      expect(containsNumberedCompoundQueryTerm(phrase, "Rack-204")).toBe(true);
    }
  });

  it("rejects partial compound hints across Unicode and identifier continuations", () => {
    for (const joiner of ["Ω", "\u0327", "١", "_", "-", "9"]) {
      expect(containsNumberedCompoundQueryTerm("Rack-204" + joiner, "Rack-204")).toBe(false);
      expect(containsNumberedCompoundQueryTerm(joiner + "Rack-204", "Rack-204")).toBe(false);
    }
  });
});

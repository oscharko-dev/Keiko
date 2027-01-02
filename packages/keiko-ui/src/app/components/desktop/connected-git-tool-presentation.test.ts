import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIVITY_LOG_OPERATION_REGISTRY } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { OPTIONAL_WIDGET_EN_MESSAGES as en } from "@/lib/i18n-messages.optional.en";
import { OPTIONAL_WIDGET_DE_MESSAGES as de } from "@/lib/i18n-messages.optional.de";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { foldToolOperationName } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import {
  CONNECTED_GIT_READ_TOOL_ALIAS,
  CONNECTED_GIT_READ_TOOL_ID,
  CONNECTED_GIT_TOOL_CONTRACT_VERSION,
  CONNECTED_GIT_WRITE_TOOL_ALIAS,
  CONNECTED_GIT_WRITE_TOOL_ID,
  connectedGitTool,
  connectedGitToolOutcomeView,
  gitWriteReasonSentence,
} from "./connected-git-tool-presentation";
import { receiptToolLabel } from "./turnEndText";

describe("connected Git tool identity", () => {
  // The UI cannot import the server, so it restates the identity; this pin reads the declaration.
  const source = (file: string): string =>
    readFileSync(join(import.meta.dirname, "../../../../../keiko-server/src", file), "utf8");
  const capture = (text: string, pattern: RegExp): string => {
    const value = pattern.exec(text)?.[1];
    if (value === undefined)
      throw new TypeError(`The server no longer declares ${String(pattern)}`);
    return value;
  };

  it.each([
    ["READ", CONNECTED_GIT_READ_TOOL_ALIAS, CONNECTED_GIT_READ_TOOL_ID, "chatGitRead.ts"],
    ["WRITE", CONNECTED_GIT_WRITE_TOOL_ALIAS, CONNECTED_GIT_WRITE_TOOL_ID, "chatGitWrite.ts"],
  ] as const)(
    "carries the %s alias, id and contract version the server declares",
    (kind, alias, id, file) => {
      const name = capture(
        source("connectedFolderToolName.ts"),
        new RegExp(`CONNECTED_FOLDER_GIT_${kind}_TOOL = "([^"]+)"`, "u"),
      );
      expect(alias).toBe(foldToolOperationName(name));
      const declared = source(`gitDelivery/${file}`);
      expect(id).toBe(capture(declared, /createToolRef\("([^"]+)", \d+\)/u));
      expect(String(CONNECTED_GIT_TOOL_CONTRACT_VERSION)).toBe(
        capture(declared, /createToolRef\("[^"]+", (\d+)\)/u),
      );
    },
  );
});

const call = { id: "x", name: CONNECTED_GIT_WRITE_TOOL_ALIAS, arguments: {} };
const result = (
  canonicalId: string,
  version: number,
  data: Record<string, unknown> = { operation: "git.push", outcome: "completed", pathCount: 0 },
): ChatToolExchange["result"] =>
  ({
    schemaVersion: 1,
    invocationId: "r",
    projectionDigest: null,
    effectStarted: false,
    metrics: { inputBytes: 1, outputBytes: 1, resultCount: 1, durationMs: 1 },
    toolRef: createToolRef(canonicalId, version),
    status: "completed",
    reason: "none",
    page: { truncated: false, reason: "none", cursor: null },
    data,
  }) as NonNullable<ChatToolExchange["result"]>;

describe("what counts as a Git call", () => {
  it("reads the alias alone while a call has no result", () => {
    expect(connectedGitTool({ call })).toBe("write");
    expect(connectedGitTool({ call: { ...call, name: CONNECTED_GIT_READ_TOOL_ALIAS } })).toBe(
      "read",
    );
    expect(connectedGitTool({ call: { ...call, name: "git_writes" } })).toBeUndefined();
  });

  it("refuses a result another tool or another contract version returned under the alias", () => {
    const foreign = { call, result: result("keiko.folder.files", 1) };
    const newer = { call, result: result(CONNECTED_GIT_WRITE_TOOL_ID, 2) };
    expect(connectedGitTool(foreign)).toBeUndefined();
    expect(connectedGitToolOutcomeView(foreign)).toBeUndefined();
    expect(connectedGitTool(newer)).toBeUndefined();
    const own = { call, result: result(CONNECTED_GIT_WRITE_TOOL_ID, 1) };
    expect(connectedGitToolOutcomeView(own)?.failure).toBeUndefined();
  });

  it("names an early-ended turn's Git receipt as a Git change, never a Jira action", () => {
    const label = receiptToolLabel(CONNECTED_GIT_WRITE_TOOL_ALIAS, (key) => key);
    expect(label).toBe("chat.git.write.tool");
  });
});

describe("a Git refusal in plain words", () => {
  it.each([
    ["base-branch-missing", "chat.git.reason.baseBranchMissing"],
    ["signature-failed", "chat.git.reason.signatureFailed"],
    ["provider-rejected", "chat.git.reason.remoteRejected"],
    ["git-missing", "chat.git.reason.gitMissing"],
    ["unsafe-repository", "chat.git.reason.unsafeRepository"],
    ["switch-overwrite", "chat.git.reason.switchOverwrite"],
    ["precondition-failed", "chat.git.reason.gitRefused"],
  ])("names a change Git refused as %s in its own sentence", (reason, sentence) => {
    const data = { operation: "git.commit", outcome: "failed", pathCount: 0, reason };
    const view = connectedGitToolOutcomeView({
      call,
      result: result(CONNECTED_GIT_WRITE_TOOL_ID, 1, data),
    });
    expect(view?.failure).toBe(sentence);
  });

  it("says a refused look-up may not read, not that it may not change", () => {
    const view = connectedGitToolOutcomeView({
      call: { ...call, name: CONNECTED_GIT_READ_TOOL_ALIAS },
      result: result(CONNECTED_GIT_READ_TOOL_ID, 1, {
        outcome: "refused",
        reason: "authority-denied",
      }),
    });
    expect(view?.failure).toBe("chat.git.reason.readNotAllowed");
  });

  // The kernel answers these after the card was approved (chatGitWritePlans `mutationResult`), so
  // the person learns what to do instead of a bare "Git did not make this change".
  it.each([
    ["approval-required", "chat.git.reason.newApproval"],
    ["approval-expired", "chat.git.reason.newApproval"],
    ["approver-not-authorized", "chat.git.reason.newApproval"],
    ["provider-policy", "chat.git.reason.policy"],
    ["untracked-files-impacted", "chat.git.reason.uncommittedChanges"],
  ])("says what to do when Git Delivery blocks an approved change as %s", (reason, sentence) => {
    const data = { operation: "git.pull", outcome: "blocked", pathCount: 0, reason };
    const view = connectedGitToolOutcomeView({
      call,
      result: result(CONNECTED_GIT_WRITE_TOOL_ID, 1, data),
    });
    expect(view?.failure).toBe(sentence);
  });
});

function failureOf(
  outcome: string,
  reason: string,
): ReturnType<typeof connectedGitToolOutcomeView> {
  const data = { operation: "git.commit", outcome, pathCount: 0, reason };
  return connectedGitToolOutcomeView({
    call,
    result: result(CONNECTED_GIT_WRITE_TOOL_ID, 1, data),
  });
}

describe("which sentence a producer reason reaches, in the rendered catalogs", () => {
  const sentence = (key: string | undefined, locale: "en" | "de"): string | undefined =>
    key === undefined ? undefined : (locale === "en" ? en : de)[key as keyof typeof en];

  it.each([
    [
      "conflict",
      "The branch changed, or another Git operation was running in this repository, while Keiko was working. Ask again.",
      "Der Branch hat sich geändert oder ein anderer Git-Vorgang lief in diesem Repository, während Keiko gearbeitet hat. Erneut fragen.",
    ],
    [
      "precondition-failed",
      "Git could not complete this change. Check the repository status.",
      "Git konnte diese Änderung nicht abschließen. Den Status des Repositorys prüfen.",
    ],
    [
      "changed-since-review",
      "The repository changed after the card was shown. Ask again to see the current state.",
      "Das Repository hat sich geändert, nachdem die Karte angezeigt wurde. Erneut fragen, um den aktuellen Stand zu sehen.",
    ],
    [
      "internal",
      "Keiko cannot tell whether Git made this change. Ask for the Git status.",
      "Keiko kann nicht sagen, ob Git diese Änderung vorgenommen hat. Nach dem Git-Status fragen.",
    ],
    [
      "no-answer",
      "The server's answer didn't arrive. The commits may already be there. Fetch before you push again.",
      "Die Antwort des Servers fehlt. Die Commits sind vielleicht schon dort. Rufe den Stand ab, bevor du erneut pushst.",
    ],
    [
      "destination-not-allowed",
      "Keiko does not push to this address. Remove the login or password from the remote address, or use an address whose host Keiko can check.",
      "Keiko pusht nicht an diese Adresse. Login oder Passwort aus der Remote-Adresse entfernen oder eine Adresse verwenden, deren Host Keiko prüfen kann.",
    ],
  ])("reads %s as its own sentence", (reason, english, german) => {
    const failure = failureOf("failed", reason)?.failure;
    expect(sentence(failure, "en")).toBe(english);
    expect(sentence(failure, "de")).toBe(german);
  });

  // Before Git ran nothing changed; a run that failed while Git worked may have changed something.
  it.each([
    ["refused", "turn-aborted", "chat.git.reason.turnStopped"],
    ["failed", "turn-aborted", "chat.git.reason.other"],
    ["blocked", "output-truncated", "chat.git.reason.tooMuchChanged"],
    ["refused", "output-truncated", "chat.git.reason.tooMuchChanged"],
    ["failed", "output-truncated", "chat.git.reason.answerCutOff"],
    ["blocked", "unrepresentable-path", "chat.git.reason.unrepresentablePath"],
    ["blocked", "unavailable", "chat.git.reason.notRun"],
    ["blocked", "preflight-block", "chat.git.reason.notRun"],
    ["refused", "internal", "chat.git.reason.notRun"],
    ["failed", "internal", "chat.git.reason.other"],
    ["blocked", "not-a-closed-reason", "chat.git.reason.notRun"],
    ["failed", "not-a-closed-reason", "chat.git.reason.other"],
  ])("reads a %s change with %s as %s", (outcome, reason, key) => {
    expect(failureOf(outcome, reason)?.failure).toBe(key);
  });

  it.each([
    ["notRun", "Git did not make this change.", "Git hat diese Änderung nicht vorgenommen."],
    [
      "answerCutOff",
      "Git's answer was cut off. Ask for the Git status.",
      "Die Antwort von Git wurde abgeschnitten. Nach dem Git-Status fragen.",
    ],
  ])("renders chat.git.reason.%s in both catalogs", (key, english, german) => {
    expect(sentence(`chat.git.reason.${key}`, "en")).toBe(english);
    expect(sentence(`chat.git.reason.${key}`, "de")).toBe(german);
  });

  it("never claims a local race is a diverged remote or an unknown outcome is unchanged", () => {
    expect(failureOf("failed", "conflict")?.failure).toBe("chat.git.reason.branchChanged");
    expect(failureOf("blocked", "conflicts")?.failure).toBe("chat.git.reason.diverged");
    expect(failureOf("failed", "precondition-failed")?.failure).not.toBe(
      "chat.git.reason.changedSinceReview",
    );
    expect(sentence("chat.git.reason.other", "en")).not.toMatch(/did not make/u);
    expect(sentence("chat.git.reason.other", "de")).not.toMatch(/nicht vorgenommen\./u);
  });
});

describe("every reason the chat.git.write operation can carry has a sentence", () => {
  const operation = ACTIVITY_LOG_OPERATION_REGISTRY.find((entry) => entry.op === "chat.git.write");
  const valuesOf = (field: "reason" | "kernelReason"): readonly string[] => {
    const spec = (
      operation?.fields as Record<string, { values?: readonly string[] }> | undefined
    )?.[field];
    return spec?.values ?? [];
  };
  // The decision card says a declined, expired or revoked approval; a completed change has no failure.
  const CARRIED_ELSEWHERE = new Set(["declined", "expired", "revoked", "succeeded", "up-to-date"]);
  const reasons = [...new Set([...valuesOf("reason"), ...valuesOf("kernelReason")])];

  it("reads the producer's closed vocabularies", () => {
    expect(reasons.length).toBeGreaterThan(40);
  });

  // Only a failed run may have changed the repository: "cannot tell" never follows a change that
  // never ran, and "did not make this change" never follows one that did.
  const pairs = reasons
    .filter((reason) => !CARRIED_ELSEWHERE.has(reason))
    .flatMap((reason) => ["failed", "blocked", "refused"].map((outcome) => [outcome, reason]));
  it.each(pairs)("resolves a %s change with %s to a sentence true for it", (outcome, reason) => {
    const key = gitWriteReasonSentence(reason, outcome);
    expect(key).toBeDefined();
    if (key === undefined) return;
    expect(en[key as keyof typeof en].length).toBeGreaterThan(10);
    expect(de[key as keyof typeof de].length).toBeGreaterThan(10);
    expect(failureOf(outcome, reason)?.failure).toBe(key);
    if (outcome === "failed") expect(key).not.toBe("chat.git.reason.notRun");
    else expect(key).not.toMatch(/^chat\.git\.reason\.(?:other|answerCutOff)$/u);
  });

  it("lets a decision card carry a declined, expired or revoked approval", () => {
    for (const reason of ["declined", "expired", "revoked"])
      expect(failureOf("approval-refused", reason)?.failure).toBeUndefined();
  });
});
